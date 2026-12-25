import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect } from "@/lib/db";
import { Course, Module, Lesson } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { captureException } from "@/lib/logger";
import * as cache from "@/lib/cache";
import { optionalLinkUrl } from "@/lib/validation/commonSchemas";
import { NON_EDITOR_LESSON_SELECT } from "../../lessonVisibility";
import { applyEffectiveLessonStatus } from "@/lib/utils/lessonGeneration";

const createLessonSchema = z.object({
  title: z.string().min(1).max(200),
  contentType: z.enum(["text", "video", "file"]).optional(),
  content: z.string().optional(),
  videoUrl: optionalLinkUrl,
  fileUrl: optionalLinkUrl,
  duration: z.number().min(0).optional(),
  order: z.number().min(0).optional(),
  isPublished: z.boolean().optional(),
  aiContext: z.string().max(10000).optional(),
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

    const moduleQuery: Record<string, unknown> = { _id: moduleId, course: id };
    if (!perms.canEdit) {
      moduleQuery.isPublished = true;
    }

    const moduleDoc = await Module.findOne(moduleQuery);

    if (!moduleDoc) {
      return NextResponse.json({ error: "Module not found" }, { status: 404 });
    }

    const lessonQuery: Record<string, unknown> = { module: moduleId };
    if (!perms.canEdit) {
      lessonQuery.isPublished = true;
    }

    const lessonsQuery = Lesson.find(lessonQuery).sort({ order: 1 });
    if (!perms.canEdit) {
      lessonsQuery.select(NON_EDITOR_LESSON_SELECT);
    }

    const lessons = await lessonsQuery;
    const normalizedLessons = lessons.map((lesson) => lesson.toJSON());
    applyEffectiveLessonStatus(normalizedLessons);

    return NextResponse.json({ lessons: normalizedLessons });
  } catch (error) {
    captureException(error, { operation: "Get lessons error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function POST(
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
    const validation = createLessonSchema.safeParse(body);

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

    const lessonCount = await Lesson.countDocuments({ module: moduleId });
    const order = validation.data.order ?? lessonCount;

    const lesson = await Lesson.create({
      ...validation.data,
      videoUrl: validation.data.videoUrl ?? undefined,
      fileUrl: validation.data.fileUrl ?? undefined,
      module: moduleId,
      order,
    });

    moduleDoc.lessons.push(lesson._id);
    await moduleDoc.save();

    cache.invalidatePrefix("courses:published");
    cache.invalidatePrefix("catalog:published");

    return NextResponse.json({ lesson }, { status: 201 });
  } catch (error) {
    captureException(error, { operation: "Create lesson error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
