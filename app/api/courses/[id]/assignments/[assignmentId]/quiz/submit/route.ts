import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect } from "@/lib/db";
import { Course, Assignment, Submission } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import {
  assignmentScore,
  attemptScore,
  bestScaledScore,
  checkDraftRevision,
  draftFrom,
  finishQuiz,
  isAttemptValid,
  quizQuestionPoints,
  savedAnswers,
} from "@/lib/utils/quizGrader";
import { captureException } from "@/lib/logger";
import { isPublishedForLearners } from "@/lib/utils/quizAvailability";

const submitQuizSchema = z.object({
  draftRevision: z.number().int().positive().max(2147483647).optional(),
  attemptNumber: z.number().int().positive().optional(),
  answers: z.record(z.string(), z.number().int().nonnegative()),
});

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
        { error: "You must be enrolled to submit quizzes" },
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

    let submission = await Submission.findOne({
      assignment: assignmentId,
      student: user.userId,
    });

    if (!submission || !submission.quizAttempts?.length) {
      return NextResponse.json(
        { error: "No active quiz attempt" },
        { status: 400 }
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
    const validation = submitQuizSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    const { answers, attemptNumber, draftRevision } = validation.data;
    const submissionId = submission._id;
    // A repeat submit for an earlier attempt returns that attempt's result,
    // even if a newer one has been started since
    let currentAttempt =
      attemptNumber === undefined
        ? submission.quizAttempts.at(-1)!
        : submission.quizAttempts.find(
            (a) => a.attemptNumber === attemptNumber
          )!;

    if (!currentAttempt) {
      return NextResponse.json({ error: "Attempt changed" }, { status: 409 });
    }

    const targetAttemptNumber = currentAttempt.attemptNumber;
    const active = isAttemptValid(
      currentAttempt.startedAt,
      assignment.quizSettings?.timeLimit
    );

    for (let retries = 0; ; retries++) {
      if (currentAttempt.completedAt) {
        break;
      }

      // Late submissions are graded from the draft, so only one that is still
      // in time could discard answers saved elsewhere
      if (
        active &&
        checkDraftRevision(
          currentAttempt,
          draftRevision,
          draftFrom(assignment.questions ?? [], answers)
        ) === "conflict"
      ) {
        return NextResponse.json(
          {
            error:
              "Your saved answers were changed in another tab or device. Check the answers shown, then submit again.",
            draftRevision: currentAttempt.draftRevision ?? 0,
            answers: savedAnswers(currentAttempt),
          },
          { status: 409 }
        );
      }

      finishQuiz(
        submission,
        assignment,
        currentAttempt,
        active ? answers : undefined
      );

      try {
        await submission.save();
        break;
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.name !== "VersionError" ||
          retries >= 5
        ) {
          throw error;
        }
        const fresh = await Submission.findOne({
          _id: submissionId,
          assignment: assignmentId,
          student: user.userId,
        });
        const attempt = fresh?.quizAttempts?.find(
          (a) => a.attemptNumber === targetAttemptNumber
        );
        if (!fresh || !attempt) {
          return NextResponse.json(
            { error: "Attempt changed" },
            { status: 409 }
          );
        }
        submission = fresh;
        currentAttempt = attempt;
      }
    }

    const score = attemptScore(currentAttempt, assignment);
    const response: {
      score: number;
      totalPoints: number;
      percentage: number;
      bestScore: number;
      attemptNumber: number;
      answers?: typeof currentAttempt.answers;
      questions?: Array<{
        id: string;
        question: string;
        options: string[];
        correctAnswer: number;
        explanation?: string;
        points: number;
      }>;
    } = {
      score,
      totalPoints: assignment.points,
      percentage: Math.round(
        assignmentScore(
          currentAttempt.score,
          currentAttempt.totalPoints ?? quizQuestionPoints(assignment),
          100
        )
      ),
      bestScore: bestScaledScore(submission, assignment) ?? score,
      attemptNumber: currentAttempt.attemptNumber,
    };

    if (perms.canEdit || assignment.quizSettings?.showCorrectAnswers) {
      response.answers = currentAttempt.answers;
      response.questions = assignment.questions?.map((q) => ({
        id: q.id,
        question: q.question,
        options: q.options,
        correctAnswer: q.correctAnswer,
        explanation: q.explanation,
        points: q.points,
      }));
    }

    return NextResponse.json(response);
  } catch (error) {
    if (error instanceof Error && error.name === "VersionError") {
      return NextResponse.json(
        { error: "Attempt changed. Please retry." },
        { status: 409 }
      );
    }
    captureException(error, { operation: "Quiz submit error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
