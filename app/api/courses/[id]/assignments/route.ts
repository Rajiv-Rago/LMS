import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect } from "@/lib/db";
import { Course, Assignment, Module } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions, canReadCourseAssignments } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { captureException } from "@/lib/logger";
import { EMPTY_QUIZ_PUBLISH_ERROR, isEmptyQuiz, publishedForLearnersFilter } from "@/lib/utils/quizAvailability";
import { parsePagination, paginationMeta } from "@/lib/utils/pagination";

const quizQuestionSchema = z.object({
  id: z.string(),
  question: z.string().min(1),
  options: z.array(z.string()).min(2).max(6),
  correctAnswer: z.number().min(0),
  explanation: z.string().optional(),
  points: z.number().min(0).default(1),
});

const quizSettingsSchema = z.object({
  timeLimit: z.number().min(1).max(480).optional(), // max 8 hours
  shuffleQuestions: z.boolean().default(false),
  showCorrectAnswers: z.boolean().default(true),
});

const projectSettingsSchema = z.object({
  maxFiles: z.number().min(1).max(20).default(5),
  maxFileSize: z.number().min(1).max(100 * 1024 * 1024).optional(), // may only lower the site limit
  allowedFileTypes: z.array(z.string()).optional(),
});

const createAssignmentSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(10000),
  moduleId: z.string().optional(),
  dueDate: z.string().datetime(),
  points: z.number().min(0).max(1000),
  submissionType: z.enum(["text", "file", "url"]).optional(),
  allowedFileTypes: z.array(z.string()).optional(),
  maxFileSize: z.number().min(0).optional(),
  isPublished: z.boolean().optional(),
  assignmentType: z.enum(["standard", "quiz", "project"]).default("standard"),
  questions: z.array(quizQuestionSchema).optional(),
  quizSettings: quizSettingsSchema.optional(),
  instructions: z.string().max(50000).optional(),
  projectSettings: projectSettingsSchema.optional(),
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;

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

    const assignmentQuery = {
      course: id,
      ...(perms.canEdit ? {} : publishedForLearnersFilter()),
    };

    const { page, limit, skip } = parsePagination(request);

    const [assignments, total] = await Promise.all([
      Assignment.find(assignmentQuery, perms.canEdit ? undefined : { questions: 0 })
        .populate({
          path: "module",
          select: "title",
          match: perms.canEdit ? { course: id } : { course: id, isPublished: true },
        })
        .sort({ dueDate: 1, _id: 1 })
        .skip(skip)
        .limit(limit),
      // The soft-delete hook only covers find queries
      Assignment.countDocuments({ ...assignmentQuery, deletedAt: null }),
    ]);

    return NextResponse.json({
      assignments,
      pagination: paginationMeta(total, page, limit),
    });
  } catch (error) {
    captureException(error, { operation: "Get assignments error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const validation = createAssignmentSchema.safeParse(body);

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

    const { moduleId, ...assignmentData } = validation.data;

    if (moduleId) {
      const invalidModuleId = validateObjectId(moduleId, "Module ID");
      if (invalidModuleId) return invalidModuleId;
      const targetModule = await Module.exists({ _id: moduleId, course: id });
      if (!targetModule) {
        return NextResponse.json({ error: "Module not found" }, { status: 404 });
      }
    }

    if (assignmentData.isPublished && isEmptyQuiz(assignmentData)) {
      return NextResponse.json({ error: EMPTY_QUIZ_PUBLISH_ERROR }, { status: 400 });
    }

    const assignment = await Assignment.create({
      ...assignmentData,
      course: id,
      module: moduleId || undefined,
      dueDate: new Date(assignmentData.dueDate),
    });

    return NextResponse.json({ assignment }, { status: 201 });
  } catch (error) {
    captureException(error, { operation: "Create assignment error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
