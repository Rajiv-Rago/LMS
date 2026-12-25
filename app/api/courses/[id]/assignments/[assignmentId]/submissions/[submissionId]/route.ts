import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect } from "@/lib/db";
import { Course, Assignment, Submission } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions, canReadCourseAssignments } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import {
  finalizeExpiredQuiz,
  sanitizeSubmissionForViewer,
} from "@/lib/utils/quizGrader";
import { captureException } from "@/lib/logger";
import { isPublishedForLearners } from "@/lib/utils/quizAvailability";
import { sendNotification } from "@/lib/notifications";

const gradeSubmissionSchema = z.object({
  grade: z.number().min(0).max(1000),
  feedback: z.string().max(5000).optional(),
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; assignmentId: string; submissionId: string }> }
) {
  try {
    const { id, assignmentId, submissionId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidAssignmentId = validateObjectId(assignmentId, "Assignment ID");
    if (invalidAssignmentId) return invalidAssignmentId;
    const invalidSubmissionId = validateObjectId(submissionId, "Submission ID");
    if (invalidSubmissionId) return invalidSubmissionId;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await dbConnect();

    const course = await Course.findById(id);

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const perms = await getCoursePermissions(course, user);

    if (!canReadCourseAssignments(perms)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const assignment = await Assignment.findOne({
      _id: assignmentId,
      course: id,
    });

    if (!assignment || (!isPublishedForLearners(assignment) && !perms.canEdit)) {
      return NextResponse.json(
        { error: "Assignment not found" },
        { status: 404 }
      );
    }

    let submission = await Submission.findOne({
      _id: submissionId,
      assignment: assignmentId,
      ...(perms.canEdit ? {} : { student: user.userId }),
    });

    if (!submission) {
      return NextResponse.json(
        { error: "Submission not found" },
        { status: 404 }
      );
    }

    // Finalise before populating: a deleted account populates as null, which
    // would fail validation on save or hide that a grade was set by hand.
    if (assignment.assignmentType === "quiz") {
      submission = await finalizeExpiredQuiz(submission, assignment);
    }

    await submission.populate([
      { path: "student", select: "name email" },
      { path: "assignment", select: "title points dueDate" },
      {
        path: "gradedBy",
        select: "name",
        options: { includeSoftDeleted: true },
      },
    ]);

    // student is null when that account has been deleted
    const isSubmissionOwner =
      submission.student?._id.toString() === user.userId;

    return NextResponse.json({
      submission: sanitizeSubmissionForViewer(submission, assignment, perms.canEdit),
      permissions: {
        canGrade: perms.canEdit,
        canEdit: isSubmissionOwner && submission.status !== "graded",
      },
    });
  } catch (error) {
    captureException(error, { operation: "Get submission error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; assignmentId: string; submissionId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id, assignmentId, submissionId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidAssignmentId = validateObjectId(assignmentId, "Assignment ID");
    if (invalidAssignmentId) return invalidAssignmentId;
    const invalidSubmissionId = validateObjectId(submissionId, "Submission ID");
    if (invalidSubmissionId) return invalidSubmissionId;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const validation = gradeSubmissionSchema.safeParse(body);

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

    if (!perms.canEdit) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const assignmentExists = await Assignment.exists({
      _id: assignmentId,
      course: id,
    });

    if (!assignmentExists) {
      return NextResponse.json(
        { error: "Assignment not found" },
        { status: 404 }
      );
    }

    const submission = await Submission.findOne({
      _id: submissionId,
      assignment: assignmentId,
    });

    if (!submission) {
      return NextResponse.json(
        { error: "Submission not found" },
        { status: 404 }
      );
    }

    if (submission.status !== "submitted") {
      return NextResponse.json(
        { error: "Can only grade submitted assignments" },
        { status: 400 }
      );
    }

    submission.grade = validation.data.grade;
    submission.feedback = validation.data.feedback;
    submission.status = "graded";
    submission.gradedAt = new Date();
    submission.gradedBy = user.userId as unknown as typeof submission.gradedBy;

    await submission.save();

    await sendNotification({
      userId: submission.student.toString(),
      type: "assignment.graded",
      title: "Assignment graded",
      message: `Your submission received ${validation.data.grade} points`,
      link: `/courses/${id}/assignments/${assignmentId}`,
    });

    return NextResponse.json({ submission });
  } catch (error) {
    if (error instanceof Error && error.name === "VersionError") {
      return NextResponse.json(
        {
          error:
            "This submission changed while you were grading it. Reload and try again.",
        },
        { status: 409 }
      );
    }
    captureException(error, { operation: "Grade submission error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
