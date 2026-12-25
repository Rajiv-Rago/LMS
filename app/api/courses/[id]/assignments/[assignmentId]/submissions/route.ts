import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect } from "@/lib/db";
import { Course, Assignment, Submission } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { captureException } from "@/lib/logger";
import { isPublishedForLearners } from "@/lib/utils/quizAvailability";
import { sanitizeSubmissionForViewer } from "@/lib/utils/quizGrader";
import { sendNotification } from "@/lib/notifications";
import { parsePagination, paginationMeta } from "@/lib/utils/pagination";
import { httpUrl } from "@/lib/validation/commonSchemas";

const createSubmissionSchema = z.object({
  content: z.string().max(50000).optional(),
  fileUrl: httpUrl.optional(),
  url: httpUrl.optional(),
  status: z.enum(["draft", "submitted"]).optional(),
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; assignmentId: string }> }
) {
  try {
    const { id, assignmentId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidAssignmentId = validateObjectId(assignmentId, "Assignment ID");
    if (invalidAssignmentId) return invalidAssignmentId;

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

    if (!perms.canEdit) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const assignment = await Assignment.findOne(
      { _id: assignmentId, course: id },
      "points questions.points"
    );

    if (!assignment) {
      return NextResponse.json(
        { error: "Assignment not found" },
        { status: 404 }
      );
    }

    const { page, limit, skip } = parsePagination(request);

    const query = { assignment: assignmentId };
    const [submissions, total] = await Promise.all([
      Submission.find(query)
        .populate("student", "name email")
        .sort({ submittedAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit),
      // The soft-delete hook only covers find queries
      Submission.countDocuments({ ...query, deletedAt: null }),
    ]);

    return NextResponse.json({
      // Scales quiz grades stored before scaling was introduced
      submissions: submissions.map((s) =>
        sanitizeSubmissionForViewer(s, assignment, true)
      ),
      pagination: paginationMeta(total, page, limit),
    });
  } catch (error) {
    captureException(error, { operation: "Get submissions error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; assignmentId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id, assignmentId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidAssignmentId = validateObjectId(assignmentId, "Assignment ID");
    if (invalidAssignmentId) return invalidAssignmentId;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const validation = createSubmissionSchema.safeParse(body);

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
        { error: "You must be enrolled to submit" },
        { status: 403 }
      );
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

    if (!assignment.isPublished) {
      return NextResponse.json(
        { error: "Assignment not available" },
        { status: 400 }
      );
    }

    if (assignment.assignmentType === "quiz") {
      return NextResponse.json(
        { error: "Quiz assignments must be submitted through the quiz endpoints" },
        { status: 400 }
      );
    }

    let submission = await Submission.findOne({
      assignment: assignmentId,
      student: user.userId,
    });

    if (submission) {
      if (submission.status === "graded" || submission.status === "returned") {
        return NextResponse.json(
          { error: "Cannot modify graded submission" },
          { status: 400 }
        );
      }

      const { content, fileUrl, url, status } = validation.data;
      // Reopening a submitted project would unlock its files again
      if (
        assignment.assignmentType === "project" &&
        submission.status === "submitted" &&
        status === "draft"
      ) {
        return NextResponse.json(
          { error: "Cannot modify submitted project" },
          { status: 400 }
        );
      }
      // Match the status read above so a save can't reopen work graded meanwhile.
      // Raising the version makes a grade based on the old answer conflict.
      const updated = await Submission.findOneAndUpdate(
        { _id: submission._id, status: submission.status },
        {
          $set: {
            ...(content !== undefined && { content }),
            ...(fileUrl !== undefined && { fileUrl }),
            ...(url !== undefined && { url }),
            ...(status !== undefined && { status }),
            ...(status === "submitted" && { submittedAt: new Date() }),
          },
          $inc: { __v: 1 },
        },
        { returnDocument: "after", runValidators: true }
      );
      if (!updated) {
        return NextResponse.json(
          {
            error:
              "This submission changed while you were saving it. Reload and try again.",
          },
          { status: 409 }
        );
      }
      submission = updated;
    } else {
      submission = await Submission.create({
        ...validation.data,
        assignment: assignmentId,
        student: user.userId,
        submittedAt:
          validation.data.status === "submitted" ? new Date() : undefined,
      });
    }

    if (submission.status === "submitted") {
      await sendNotification({
        userId: course.instructor.toString(),
        type: "assignment.submitted",
        title: "New submission",
        message: `A student submitted "${assignment.title}"`,
        link: `/courses/${id}/assignments/${assignmentId}/submissions`,
      });
    }

    // A quiz converted to another type still carries its attempts
    return NextResponse.json(
      {
        submission: sanitizeSubmissionForViewer(
          submission,
          assignment,
          perms.canEdit
        ),
      },
      { status: submission.isNew ? 201 : 200 }
    );
  } catch (error) {
    captureException(error, { operation: "Create submission error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
