import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { dbConnect } from "@/lib/db";
import { Course, Module, Lesson, LessonProgress } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { captureException } from "@/lib/logger";
import * as cache from "@/lib/cache";
import { optionalLinkUrl } from "@/lib/validation/commonSchemas";
import {
  hasSavedLessonContent,
  isLessonGenerationActive,
  resolveEffectiveLessonStatus,
} from "@/lib/utils/lessonGeneration";
import { stripEditorOnlyLessonFields } from "../../../lessonVisibility";

const youtubeMetadataSchema = z
  .object({
    videoId: z.string(),
    channelName: z.string(),
    channelId: z.string(),
    thumbnailUrl: z.string(),
    viewCount: z.number().optional(),
    publishedAt: z.string().optional(),
    videoDuration: z.string().optional(),
  })
  .optional()
  .nullable();

const updateLessonSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  contentType: z.enum(["text", "video", "file"]).optional(),
  content: z.string().optional(),
  videoUrl: optionalLinkUrl,
  fileUrl: optionalLinkUrl,
  duration: z.number().min(0).optional().nullable(),
  order: z.number().min(0).optional(),
  isPublished: z.boolean().optional(),
  aiContext: z.string().max(10000).optional().nullable(),
  youtubeMetadata: youtubeMetadataSchema,
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; moduleId: string; lessonId: string }> }
) {
  try {
    const { id, moduleId, lessonId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidModuleId = validateObjectId(moduleId, "Module ID");
    if (invalidModuleId) return invalidModuleId;
    const invalidLessonId = validateObjectId(lessonId, "Lesson ID");
    if (invalidLessonId) return invalidLessonId;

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

    const lesson = await Lesson.findOne({
      _id: lessonId,
      module: moduleId,
    });

    if (!lesson) {
      return NextResponse.json({ error: "Lesson not found" }, { status: 404 });
    }

    if (!lesson.isPublished && !perms.canEdit) {
      return NextResponse.json({ error: "Lesson not found" }, { status: 404 });
    }

    const lessonPayload: Record<string, unknown> = {
      ...lesson.toObject(),
      generationStatus: resolveEffectiveLessonStatus(lesson),
    };

    return NextResponse.json({
      lesson: perms.canEdit
        ? lessonPayload
        : stripEditorOnlyLessonFields(lessonPayload),
      isOwnedCourse: !!course.owner,
      permissions: {
        canEdit: perms.canEdit,
        isSharedWith: perms.isSharedWith,
      },
    });
  } catch (error) {
    captureException(error, { operation: "Get lesson error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; moduleId: string; lessonId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id, moduleId, lessonId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidModuleId = validateObjectId(moduleId, "Module ID");
    if (invalidModuleId) return invalidModuleId;
    const invalidLessonId = validateObjectId(lessonId, "Lesson ID");
    if (invalidLessonId) return invalidLessonId;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await request.json();
    const validation = updateLessonSchema.safeParse(body);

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

    const lesson = await Lesson.findOne({ _id: lessonId, module: moduleId });

    if (!lesson) {
      return NextResponse.json({ error: "Lesson not found" }, { status: 404 });
    }

    if (isLessonGenerationActive(lesson) || lesson.resourceRefreshStartedAt && Date.now() - lesson.resourceRefreshStartedAt.getTime() < 120000) {
      return NextResponse.json({ error: "Lesson is busy. Please try again shortly." }, { status: 409 });
    }

    const { title, contentType, content, videoUrl, fileUrl, duration, order, isPublished, aiContext, youtubeMetadata } = validation.data;
    if (lesson.generationStatus === "generating") {
      lesson.generationStatus = hasSavedLessonContent(lesson) ? "completed" : "failed";
    }
    if (title !== undefined) lesson.title = title;
    if (contentType !== undefined && contentType !== lesson.contentType) {
      lesson.sources = [];
      lesson.learningResources = [];
      lesson.keyTakeaways = [];
      lesson.previousContent = undefined;
      lesson.previousKeyTakeaways = undefined;
      lesson.previousSources = undefined;
      lesson.previousLearningResources = undefined;
    }
    if (contentType !== undefined) lesson.contentType = contentType;
    if (content !== undefined) lesson.content = content;
    // Video details describe the link, so they go when it is removed
    if (videoUrl === null && lesson.videoUrl && youtubeMetadata === undefined) {
      lesson.youtubeMetadata = undefined;
    }
    if (videoUrl !== undefined) lesson.videoUrl = videoUrl ?? undefined;
    if (fileUrl !== undefined) lesson.fileUrl = fileUrl ?? undefined;
    if (duration !== undefined) lesson.duration = duration ?? undefined;
    if (order !== undefined) lesson.order = order;
    if (isPublished !== undefined) lesson.isPublished = isPublished;
    if (aiContext !== undefined) lesson.aiContext = aiContext ?? undefined;
    if (youtubeMetadata !== undefined) {
      if (youtubeMetadata) {
        lesson.youtubeMetadata = {
          ...youtubeMetadata,
          publishedAt: youtubeMetadata.publishedAt
            ? new Date(youtubeMetadata.publishedAt)
            : undefined,
        };
      } else {
        lesson.youtubeMetadata = undefined;
      }
    }

    // Saving non-blank content on a skeleton or failed lesson marks it completed
    if (
      content !== undefined &&
      content.trim().length > 0 &&
      (lesson.generationStatus === "skeleton" || lesson.generationStatus === "failed")
    ) {
      lesson.generationStatus = "completed";
    }
    // Handle type conversion: video->text resets generation status
    if (contentType === "text" && !content) {
      lesson.generationStatus = "skeleton";
    }
    // Handle type conversion: text->video marks as completed
    if (contentType === "video" && youtubeMetadata) {
      lesson.generationStatus = "completed";
    }

    await lesson.save();

    cache.invalidatePrefix("courses:published");
    cache.invalidatePrefix("catalog:published");

    return NextResponse.json({ lesson });
  } catch (error) {
    captureException(error, { operation: "Update lesson error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; moduleId: string; lessonId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const { id, moduleId, lessonId } = await params;
    const invalidId = validateObjectId(id, "Course ID");
    if (invalidId) return invalidId;
    const invalidModuleId = validateObjectId(moduleId, "Module ID");
    if (invalidModuleId) return invalidModuleId;
    const invalidLessonId = validateObjectId(lessonId, "Lesson ID");
    if (invalidLessonId) return invalidLessonId;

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

    const lesson = await Lesson.findOne({ _id: lessonId, module: moduleId });

    if (!lesson) {
      return NextResponse.json({ error: "Lesson not found" }, { status: 404 });
    }

    moduleDoc.lessons = moduleDoc.lessons.filter(
      (l: { toString: () => string }) => l.toString() !== lessonId
    );
    await moduleDoc.save();

    await lesson.deleteOne();
    await LessonProgress.deleteMany({ course: id, lesson: lessonId });

    cache.invalidatePrefix("courses:published");
    cache.invalidatePrefix("catalog:published");

    return NextResponse.json({ message: "Lesson deleted successfully" });
  } catch (error) {
    captureException(error, { operation: "Delete lesson error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
