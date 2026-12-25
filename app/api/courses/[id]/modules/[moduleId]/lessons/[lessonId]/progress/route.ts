import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect } from "@/lib/db";
import { Course, Module, Lesson, LessonProgress } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { captureException } from "@/lib/logger";
import { loadCourseProgress } from "@/lib/loadCourseProgress";

const updateProgressSchema = z
  .object({
    done: z.boolean().optional(),
    visited: z.literal(true).optional(),
  })
  .refine((body) => body.done !== undefined || body.visited !== undefined, {
    message: "Provide done or visited",
  });

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; moduleId: string; lessonId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id, moduleId, lessonId } = await params;
    const invalidId =
      validateObjectId(id, "Course ID") ??
      validateObjectId(moduleId, "Module ID") ??
      validateObjectId(lessonId, "Lesson ID");
    if (invalidId) return invalidId;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const validation = updateProgressSchema.safeParse(
      await request.json().catch(() => null)
    );

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    await dbConnect();

    const course = await Course.findById(id);

    if (!course || !(await getCoursePermissions(course, user)).canView) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    // Drafts have no progress, for editors too
    const moduleDoc = await Module.exists({ _id: moduleId, course: id, isPublished: true });

    if (!moduleDoc) {
      return NextResponse.json({ error: "Module not found" }, { status: 404 });
    }

    const lesson = await Lesson.exists({ _id: lessonId, module: moduleId, isPublished: true });

    if (!lesson) {
      return NextResponse.json({ error: "Lesson not found" }, { status: 404 });
    }

    // The unique index must exist, or concurrent upserts could insert twice
    await LessonProgress.init();

    const { done, visited } = validation.data;
    const now = new Date();
    const record = await LessonProgress.findOneAndUpdate(
      { user: user.userId, lesson: lessonId },
      {
        $setOnInsert: { course: id },
        // $min keeps the first time a lesson was marked done
        ...(done && { $min: { completedAt: now } }),
        ...(visited && { $max: { lastVisitedAt: now } }),
        ...(done === false && { $unset: { completedAt: 1 } }),
      },
      // Undoing alone never needs a new record
      { upsert: Boolean(done || visited), returnDocument: "after" }
    ).lean();

    return NextResponse.json({
      lessonId,
      done: Boolean(record?.completedAt),
      completedAt: record?.completedAt ?? null,
      progress: await loadCourseProgress(user.userId, course._id),
    });
  } catch (error) {
    captureException(error, { operation: "Update lesson progress error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
