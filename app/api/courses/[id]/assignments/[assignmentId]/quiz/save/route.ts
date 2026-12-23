import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect } from "@/lib/db";
import { Course, Assignment, Submission } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { isAttemptValid, savedAnswers } from "@/lib/utils/quizGrader";
import { captureException } from "@/lib/logger";

const saveQuizSchema = z.object({
  draftRevision: z.number().int().positive().max(2147483647).optional(),
  attemptNumber: z.number().int().positive(),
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

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const validation = saveQuizSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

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

    if (!assignment || (!assignment.isPublished && !perms.canEdit)) {
      return NextResponse.json({ error: "Quiz not found" }, { status: 404 });
    }

    if (!assignment.isPublished) {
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

    const submissionId = submission._id;
    let currentAttempt = submission.quizAttempts.at(-1)!;
    const { answers, attemptNumber, draftRevision: requestedRevision } =
      validation.data;

    if (currentAttempt.attemptNumber !== attemptNumber) {
      return NextResponse.json({ error: "Attempt changed" }, { status: 409 });
    }

    const active = isAttemptValid(
      currentAttempt.startedAt,
      assignment.quizSettings?.timeLimit
    );

    const draft = (assignment.questions ?? []).flatMap((q) => {
      const selectedAnswer = answers[q.id];
      return Number.isInteger(selectedAnswer) &&
        selectedAnswer >= 0 &&
        selectedAnswer < q.options.length
        ? [{ questionId: q.id, selectedAnswer }]
        : [];
    });

    for (let retries = 0; ; retries++) {
      if (currentAttempt.completedAt || !active) {
        return NextResponse.json(
          {
            error: currentAttempt.completedAt
              ? "Attempt already submitted"
              : "Time limit exceeded",
          },
          { status: 409 }
        );
      }

      const stored = currentAttempt.draftRevision ?? 0;
      const revision = requestedRevision ?? stored + 1;

      if (revision <= stored) {
        const saved = savedAnswers(currentAttempt);
        if (
          revision === stored &&
          draft.length === Object.keys(saved).length &&
          draft.every((a) => saved[a.questionId] === a.selectedAnswer)
        ) {
          return NextResponse.json({ saved: true, draftRevision: stored });
        }
        return NextResponse.json(
          { error: "Draft conflict", draftRevision: stored },
          { status: 409 }
        );
      }

      currentAttempt.draftRevision = revision;
      currentAttempt.draft = draft;

      try {
        await submission.save();
        return NextResponse.json({ saved: true, draftRevision: revision });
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
        const attempt = fresh?.quizAttempts?.at(-1);
        if (!fresh || !attempt || attempt.attemptNumber !== attemptNumber) {
          return NextResponse.json(
            { error: "Attempt changed" },
            { status: 409 }
          );
        }
        submission = fresh;
        currentAttempt = attempt;
      }
    }
  } catch (error) {
    if (error instanceof Error && error.name === "VersionError") {
      return NextResponse.json(
        { error: "Attempt changed. Please retry." },
        { status: 409 }
      );
    }
    captureException(error, { operation: "Quiz save error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
