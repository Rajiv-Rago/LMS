import { NextRequest, NextResponse } from "next/server";
import { dbConnect } from "@/lib/db";
import { Course, Assignment, Submission } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import {
  finalizeExpiredQuiz,
  getRemainingTime,
  savedAnswers,
  shuffleArray,
  stripQuizQuestionAnswers,
} from "@/lib/utils/quizGrader";
import { captureException } from "@/lib/logger";
import { isPublishedForLearners } from "@/lib/utils/quizAvailability";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; assignmentId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id, assignmentId } = await params;
    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const idError = validateObjectId(id, "course ID");
    if (idError) return idError;

    const assignmentIdError = validateObjectId(assignmentId, "assignment ID");
    if (assignmentIdError) return assignmentIdError;

    await dbConnect();

    const course = await Course.findById(id);
    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const perms = await getCoursePermissions(course, user);

    if (!perms.isEnrolled) {
      return NextResponse.json(
        { error: "You must be enrolled to take quizzes" },
        { status: 403 }
      );
    }

    const assignment = await Assignment.findOne({
      _id: assignmentId,
      course: id,
      assignmentType: "quiz",
    });

    if (!assignment || (!isPublishedForLearners(assignment) && !perms.canEdit)) {
      return NextResponse.json({ error: "Quiz not found" }, { status: 404 });
    }

    if (!isPublishedForLearners(assignment)) {
      return NextResponse.json(
        { error: "Quiz not available" },
        { status: 400 }
      );
    }

    for (let retries = 0; ; retries++) {
      let submission = await Submission.findOne({
        assignment: assignmentId,
        student: user.userId,
      });

      if (submission) {
        submission = await finalizeExpiredQuiz(submission, assignment);
      }

      const lastAttempt = submission?.quizAttempts?.at(-1);
      if (lastAttempt && !lastAttempt.completedAt) {
        const questions = assignment.quizSettings?.shuffleQuestions
          ? shuffleArray(assignment.questions || [])
          : assignment.questions || [];

        const studentQuestions = stripQuizQuestionAnswers(questions);

        return NextResponse.json({
          answers: savedAnswers(lastAttempt),
          attempt: {
            draftRevision: lastAttempt.draftRevision ?? 0,
            attemptNumber: lastAttempt.attemptNumber,
            startedAt: lastAttempt.startedAt,
            remainingTime: getRemainingTime(
              lastAttempt.startedAt,
              assignment.quizSettings?.timeLimit
            ),
          },
          questions: studentQuestions,
          totalPoints: assignment.points,
        });
      }

      const attemptNumber = (submission?.quizAttempts?.length ?? 0) + 1;
      const newAttempt = {
        attemptNumber,
        answers: [],
        score: 0,
        startedAt: new Date(),
      };

      try {
        if (!submission) {
          submission = await Submission.create({
            assignment: assignmentId,
            student: user.userId,
            status: "draft",
            quizAttempts: [newAttempt],
          });
        } else {
          submission.quizAttempts = submission.quizAttempts || [];
          submission.quizAttempts.push(newAttempt);
          await submission.save();
        }
      } catch (error) {
        const isDuplicateKey =
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          (error as { code?: number }).code === 11000;
        const isVersionError =
          error instanceof Error && error.name === "VersionError";
        if ((isDuplicateKey || isVersionError) && retries < 5) {
          continue;
        }
        throw error;
      }

      const questions = assignment.quizSettings?.shuffleQuestions
        ? shuffleArray(assignment.questions || [])
        : assignment.questions || [];

      const studentQuestions = stripQuizQuestionAnswers(questions);

      return NextResponse.json({
        answers: {},
        attempt: {
          draftRevision: 0,
          attemptNumber,
          startedAt: newAttempt.startedAt,
          remainingTime: getRemainingTime(
            newAttempt.startedAt,
            assignment.quizSettings?.timeLimit
          ),
        },
        questions: studentQuestions,
        totalPoints: assignment.points,
      });
    }
  } catch (error) {
    if (error instanceof Error && error.name === "VersionError") {
      return NextResponse.json(
        { error: "Attempt changed. Please retry." },
        { status: 409 }
      );
    }
    captureException(error, { operation: "Quiz start error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
