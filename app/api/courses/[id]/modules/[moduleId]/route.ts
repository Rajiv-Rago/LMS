import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect, withTransaction } from "@/lib/db";
import { Course, Module, Lesson, LessonProgress } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { captureException } from "@/lib/logger";
import * as cache from "@/lib/cache";
import { NON_EDITOR_LESSON_SELECT } from "../lessonVisibility";
import { applyEffectiveLessonStatus } from "@/lib/utils/lessonGeneration";

const updateModuleSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional().nullable(),
  order: z.number().min(0).optional(),
  isPublished: z.boolean().optional(),
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; moduleId: string }> }
) {
  try {
    const { id, moduleId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidModuleId = validateObjectId(moduleId, "Module ID");
    if (invalidModuleId) return invalidModuleId;

    const user = await authenticate(request);

    await dbConnect();

    const course = await Course.findById(id);

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const perms = await getCoursePermissions(course, user);

    if (!perms.canView) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const moduleQuery: Record<string, unknown> = {
      _id: moduleId,
      course: id,
    };
    if (!perms.canEdit) {
      moduleQuery.isPublished = true;
    }

    const moduleDoc = await Module.findOne(moduleQuery).populate(
      perms.canEdit
        ? { path: "lessons" }
        : {
            path: "lessons",
            match: { isPublished: true },
            select: NON_EDITOR_LESSON_SELECT,
          }
    );

    if (!moduleDoc) {
      return NextResponse.json({ error: "Module not found" }, { status: 404 });
    }

    const moduleObj = moduleDoc.toJSON();
    applyEffectiveLessonStatus(moduleObj.lessons);

    return NextResponse.json({
      module: moduleObj,
      permissions: {
        canEdit: perms.canEdit,
      },
    });
  } catch (error) {
    captureException(error, { operation: "Get module error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; moduleId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id, moduleId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidModuleId = validateObjectId(moduleId, "Module ID");
    if (invalidModuleId) return invalidModuleId;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const validation = updateModuleSchema.safeParse(body);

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

    const moduleDoc = await Module.findOne({ _id: moduleId, course: id });

    if (!moduleDoc) {
      return NextResponse.json({ error: "Module not found" }, { status: 404 });
    }

    const { title, description, order, isPublished } = validation.data;
    if (title !== undefined) moduleDoc.title = title;
    if (description !== undefined) moduleDoc.description = description ?? undefined;
    if (order !== undefined) moduleDoc.order = order;
    if (isPublished !== undefined) moduleDoc.isPublished = isPublished;
    await moduleDoc.save();

    cache.invalidatePrefix("courses:published");
    cache.invalidatePrefix("catalog:published");

    return NextResponse.json({ module: moduleDoc });
  } catch (error) {
    captureException(error, { operation: "Update module error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; moduleId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id, moduleId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidModuleId = validateObjectId(moduleId, "Module ID");
    if (invalidModuleId) return invalidModuleId;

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

    const moduleDoc = await Module.findOne({ _id: moduleId, course: id });

    if (!moduleDoc) {
      return NextResponse.json({ error: "Module not found" }, { status: 404 });
    }

    await withTransaction(async (session) => {
      const lessonIds = await Lesson.find({ module: moduleId })
        .session(session ?? null)
        .distinct("_id");
      await LessonProgress.deleteMany(
        { course: id, lesson: { $in: lessonIds } },
        { session }
      );
      await Lesson.deleteMany({ module: moduleId }, { session });
      course.modules = course.modules.filter(
        (m: { toString: () => string }) => m.toString() !== moduleId
      );
      await course.save({ session });
      await moduleDoc.deleteOne({ session });
    });

    cache.invalidatePrefix("courses:published");
    cache.invalidatePrefix("catalog:published");

    return NextResponse.json({ message: "Module deleted successfully" });
  } catch (error) {
    captureException(error, { operation: "Delete module error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
