import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect, withTransaction } from "@/lib/db";
import { Course, Assignment, Submission, Module } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions, canReadCourseAssignments } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import {
  finalizeExpiredQuiz,
  sanitizeSubmissionForViewer,
  stripQuizQuestionAnswers,
} from "@/lib/utils/quizGrader";
import { maxUploadBytes } from "@/lib/uploadLimits";
import { captureException } from "@/lib/logger";
import { EMPTY_QUIZ_PUBLISH_ERROR, isEmptyQuiz, isPublishedForLearners } from "@/lib/utils/quizAvailability";
import { deleteSubmissionFiles } from "@/lib/submissionFiles";

const quizQuestionSchema = z.object({
  id: z.string(),
  question: z.string().min(1),
  options: z.array(z.string()).min(2).max(6),
  correctAnswer: z.number().min(0),
  explanation: z.string().optional(),
  points: z.number().min(0).default(1),
});

const quizSettingsSchema = z.object({
  timeLimit: z.number().min(1).max(480).optional(),
  shuffleQuestions: z.boolean().optional(),
  showCorrectAnswers: z.boolean().optional(),
});

const projectSettingsSchema = z.object({
  maxFiles: z.number().min(1).max(20).optional(),
  maxFileSize: z.number().min(1).max(100 * 1024 * 1024).optional(),
  allowedFileTypes: z.array(z.string()).optional(),
});

const updateAssignmentSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().min(1).max(10000).optional(),
  moduleId: z.string().optional().nullable(),
  dueDate: z.string().datetime().optional(),
  points: z.number().min(0).max(1000).optional(),
  submissionType: z.enum(["text", "file", "url"]).optional(),
  allowedFileTypes: z.array(z.string()).optional(),
  maxFileSize: z.number().min(0).optional(),
  isPublished: z.boolean().optional(),
  assignmentType: z.enum(["standard", "quiz", "project"]).optional(),
  questions: z.array(quizQuestionSchema).optional(),
  quizSettings: quizSettingsSchema.optional(),
  instructions: z.string().max(50000).optional(),
  projectSettings: projectSettingsSchema.optional(),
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

    if (!canReadCourseAssignments(perms)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const assignment = await Assignment.findOne({
      _id: assignmentId,
      course: id,
    }).populate({
      path: "module",
      select: "title",
      match: perms.canEdit ? { course: id } : { course: id, isPublished: true },
    });

    if (!assignment || (!isPublishedForLearners(assignment) && !perms.canEdit)) {
      return NextResponse.json(
        { error: "Assignment not found" },
        { status: 404 }
      );
    }

    let submission = null;
    if (user && !perms.isInstructor) {
      submission = await Submission.findOne({
        assignment: assignmentId,
        student: user.userId,
      });
    }

    if (submission && assignment.assignmentType === "quiz") {
      submission = await finalizeExpiredQuiz(submission, assignment);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const assignmentData: any = assignment.toObject();

    // Questions can outlive a change of assignment type
    if (!perms.canEdit && assignment.questions) {
      assignmentData.questions = stripQuizQuestionAnswers(assignment.questions);
    }

    const submissionData = submission
      ? sanitizeSubmissionForViewer(submission, assignment, perms.canEdit)
      : null;

    return NextResponse.json({
      assignment: assignmentData,
      submission: submissionData,
      maxUploadBytes: maxUploadBytes(assignment.projectSettings),
      permissions: {
        canEdit: perms.canEdit,
        canSubmit: perms.isEnrolled && !perms.isInstructor,
        canGrade: perms.canEdit,
      },
    });
  } catch (error) {
    captureException(error, { operation: "Get assignment error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PATCH(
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
    const validation = updateAssignmentSchema.safeParse(body);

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

    const assignment = await Assignment.findOne({
      _id: assignmentId,
      course: id,
    });

    if (!assignment) {
      return NextResponse.json(
        { error: "Assignment not found" },
        { status: 404 }
      );
    }

    const {
      moduleId, dueDate, title, description, points, submissionType,
      allowedFileTypes, maxFileSize, isPublished, assignmentType,
      questions, quizSettings, instructions, projectSettings,
    } = validation.data;

    if (moduleId !== undefined) {
      if (moduleId) {
        const invalidModuleId = validateObjectId(moduleId, "Module ID");
        if (invalidModuleId) return invalidModuleId;
        const targetModule = await Module.exists({ _id: moduleId, course: id });
        if (!targetModule) {
          return NextResponse.json({ error: "Module not found" }, { status: 404 });
        }
      }
      assignment.module = (moduleId || undefined) as typeof assignment.module;
    }
    if (dueDate) {
      assignment.dueDate = new Date(dueDate);
    }
    if (title !== undefined) assignment.title = title;
    if (description !== undefined) assignment.description = description;
    if (points !== undefined) assignment.points = points;
    if (submissionType !== undefined) assignment.submissionType = submissionType;
    if (allowedFileTypes !== undefined) assignment.allowedFileTypes = allowedFileTypes;
    if (maxFileSize !== undefined) assignment.maxFileSize = maxFileSize;
    if (isPublished !== undefined) assignment.isPublished = isPublished;
    if (assignmentType !== undefined) assignment.assignmentType = assignmentType;
    if (questions !== undefined) assignment.questions = questions;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (quizSettings !== undefined) assignment.quizSettings = quizSettings as any;
    if (instructions !== undefined) assignment.instructions = instructions;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (projectSettings !== undefined) assignment.projectSettings = projectSettings as any;

    if (assignment.isPublished && isEmptyQuiz(assignment)) {
      if (isPublished) {
        return NextResponse.json({ error: EMPTY_QUIZ_PUBLISH_ERROR }, { status: 400 });
      }
      // Removing the last question takes the quiz back to draft
      if (questions !== undefined || assignmentType !== undefined) {
        assignment.isPublished = false;
      }
    }

    await assignment.save();

    return NextResponse.json({ assignment });
  } catch (error) {
    captureException(error, { operation: "Update assignment error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(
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

    await dbConnect();

    const course = await Course.findById(id);

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const perms = await getCoursePermissions(course, user);

    if (!perms.canEdit) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const assignment = await Assignment.findOne({
      _id: assignmentId,
      course: id,
    });

    if (!assignment) {
      return NextResponse.json(
        { error: "Assignment not found" },
        { status: 404 }
      );
    }

    let submissionIds: string[] = [];
    await withTransaction(async (session) => {
      const docs = await Submission.find({ assignment: assignmentId }, { _id: 1 })
        .setOptions({ includeSoftDeleted: true })
        .session(session ?? null)
        .lean();
      submissionIds = docs.map((s) => s._id.toString());
      await Submission.deleteMany({ assignment: assignmentId }, { session });
      await assignment.deleteOne({ session });
    });

    // Only after the commit: a stray file is harmless, a record whose file is
    // gone is not. The assignment is deleted even if this fails.
    try {
      await deleteSubmissionFiles(submissionIds);
    } catch (error) {
      captureException(error, {
        operation: "Delete assignment file cleanup",
        assignmentId,
        submissionIds,
      });
    }

    return NextResponse.json({ message: "Assignment deleted successfully" });
  } catch (error) {
    captureException(error, { operation: "Delete assignment error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
