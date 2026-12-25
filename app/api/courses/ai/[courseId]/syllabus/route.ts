import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import mongoose from "mongoose";
import { dbConnect } from "@/lib/db";
import { Course, Module, Lesson, LessonProgress } from "@/lib/models";
import { authenticate, requireCsrf } from "@/lib/auth";
import { validateObjectId } from "@/lib/utils/validateObjectId";
import { recalculateModuleStatus } from "@/lib/utils/moduleStatusUpdater";
import { captureException } from "@/lib/logger";
import { applyEffectiveLessonStatus } from "@/lib/utils/lessonGeneration";
import * as cache from "@/lib/cache";
import { getPurgeDate, isAutoPurgeEnabled } from "@/lib/courseTrash";

const updateModuleSchema = z.object({
  _id: z.string().optional(),
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  order: z.number().min(0),
  lessons: z.array(
    z.object({
      _id: z.string().optional(),
      title: z.string().min(1).max(200),
      lessonOutline: z.string().max(2000),
      order: z.number().min(0),
    })
  ),
});

const updateSyllabusSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(5000).optional(),
  modules: z.array(updateModuleSchema).optional(),
});

type UpdateSyllabusInput = z.infer<typeof updateSyllabusSchema>;
type UpdateModuleInput = z.infer<typeof updateModuleSchema>;

function serializeSyllabusCourse(course: { toJSON: () => object }) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const courseObj = course.toJSON() as any;
  for (const mod of courseObj.modules ?? []) {
    applyEffectiveLessonStatus(mod?.lessons);
  }
  return courseObj;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ courseId: string }> }
) {
  try {
    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { courseId } = await params;

    if (!mongoose.Types.ObjectId.isValid(courseId)) {
      return NextResponse.json({ error: "Invalid course ID" }, { status: 400 });
    }

    await dbConnect();

    const course = await Course.findOne({
      _id: courseId,
      owner: user.userId,
    }).populate({
      path: "modules",
      match: { course: courseId },
      populate: {
        path: "lessons",
        model: "Lesson",
      },
    });

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    return NextResponse.json({ course: serializeSyllabusCourse(course) });
  } catch (error) {
    captureException(error, { operation: "Get syllabus error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ courseId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { courseId } = await params;

    if (!mongoose.Types.ObjectId.isValid(courseId)) {
      return NextResponse.json({ error: "Invalid course ID" }, { status: 400 });
    }

    const body = await request.json();
    const validation = updateSyllabusSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    await dbConnect();

    const course = await Course.findOne({
      _id: courseId,
      owner: user.userId,
    });

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const updates = validation.data as UpdateSyllabusInput;

    if (updates.title) {
      course.title = updates.title;
    }

    if (updates.description) {
      course.description = updates.description;
    }

    if (updates.modules) {
      const existingModuleIds = new Set(
        updates.modules.filter((m) => m._id).map((m) => m._id)
      );

      // Fetch all current modules and their lessons in batch to avoid N+1 queries
      const currentModules = await Module.find({ course: courseId });
      const currentModuleIds = currentModules.map((m) => m._id);
      const currentModuleIdSet = new Set(
        currentModuleIds.map((id) => id.toString())
      );
      const allCurrentLessons = await Lesson.find({
        module: { $in: currentModuleIds },
      });

      // Group lessons by module for quick lookup
      const lessonsByModule = new Map<string, typeof allCurrentLessons>();
      for (const lesson of allCurrentLessons) {
        const moduleIdStr = lesson.module.toString();
        if (!lessonsByModule.has(moduleIdStr)) {
          lessonsByModule.set(moduleIdStr, []);
        }
        lessonsByModule.get(moduleIdStr)!.push(lesson);
      }

      // Verify all supplied module/lesson IDs belong to this course before modifying anything
      for (const moduleData of updates.modules as UpdateModuleInput[]) {
        if (moduleData._id !== undefined) {
          if (!mongoose.Types.ObjectId.isValid(moduleData._id)) {
            return NextResponse.json(
              { error: "Invalid module ID" },
              { status: 400 }
            );
          }
          if (!currentModuleIdSet.has(moduleData._id)) {
            return NextResponse.json(
              { error: "Module does not belong to this course" },
              { status: 404 }
            );
          }
        }

        const allowedLessonIds = moduleData._id
          ? new Set(
              (lessonsByModule.get(moduleData._id) || []).map((l) =>
                l._id.toString()
              )
            )
          : null;

        for (const lessonData of moduleData.lessons) {
          if (lessonData._id !== undefined) {
            if (!mongoose.Types.ObjectId.isValid(lessonData._id)) {
              return NextResponse.json(
                { error: "Invalid lesson ID" },
                { status: 400 }
              );
            }
            if (!allowedLessonIds || !allowedLessonIds.has(lessonData._id)) {
              return NextResponse.json(
                { error: "Lesson does not belong to this course" },
                { status: 404 }
              );
            }
          }
        }
      }

      // Delete modules and their lessons that are no longer in the update
      const modulesToDelete = currentModules.filter(
        (m) => !existingModuleIds.has(m._id.toString())
      );
      if (modulesToDelete.length > 0) {
        const moduleIdsToDelete = modulesToDelete.map((m) => m._id);
        await Lesson.deleteMany({ module: { $in: moduleIdsToDelete } });
        await LessonProgress.deleteMany({
          course: courseId,
          lesson: {
            $in: moduleIdsToDelete.flatMap((id) =>
              (lessonsByModule.get(id.toString()) ?? []).map((l) => l._id)
            ),
          },
        });
        await Module.deleteMany({ _id: { $in: moduleIdsToDelete } });
      }

      const moduleIds: mongoose.Types.ObjectId[] = [];

      for (const moduleData of updates.modules as UpdateModuleInput[]) {
        let courseModule;

        if (moduleData._id && mongoose.Types.ObjectId.isValid(moduleData._id)) {
          courseModule = currentModules.find(
            (m) => m._id.toString() === moduleData._id
          );

          if (courseModule) {
            courseModule.title = moduleData.title;
            courseModule.description = moduleData.description;
            courseModule.order = moduleData.order;
            await courseModule.save();
          }
        }

        if (!courseModule) {
          courseModule = await Module.create({
            title: moduleData.title,
            description: moduleData.description,
            course: courseId,
            order: moduleData.order,
            contentStatus: "skeleton",
            isPublished: false,
          });
        }

        const existingLessonIds = new Set(
          moduleData.lessons.filter((l) => l._id).map((l) => l._id)
        );

        // Use pre-fetched lessons instead of querying again
        const moduleLessons =
          lessonsByModule.get(courseModule._id.toString()) || [];

        // Delete lessons that are no longer in the update
        const lessonsToDelete = moduleLessons.filter(
          (l) => !existingLessonIds.has(l._id.toString())
        );
        if (lessonsToDelete.length > 0) {
          await Lesson.deleteMany({
            _id: { $in: lessonsToDelete.map((l) => l._id) },
          });
          await LessonProgress.deleteMany({
            course: courseId,
            lesson: { $in: lessonsToDelete.map((l) => l._id) },
          });
        }

        const lessonIds: mongoose.Types.ObjectId[] = [];

        for (const lessonData of moduleData.lessons) {
          let lesson;

          if (lessonData._id && mongoose.Types.ObjectId.isValid(lessonData._id)) {
            // Use pre-fetched lesson instead of querying
            lesson = moduleLessons.find(
              (l) => l._id.toString() === lessonData._id
            );

            if (lesson) {
              lesson.title = lessonData.title;
              lesson.lessonOutline = lessonData.lessonOutline;
              lesson.order = lessonData.order;

              // A new outline keeps saved content: it may be hand-written, and
              // only an explicit regeneration may replace it.
              await lesson.save();
            }
          }

          if (!lesson) {
            lesson = await Lesson.create({
              title: lessonData.title,
              module: courseModule._id,
              contentType: "text",
              content: "",
              order: lessonData.order,
              generationStatus: "skeleton",
              lessonOutline: lessonData.lessonOutline,
              isPublished: false,
            });
          }

          lessonIds.push(lesson._id);
        }

        courseModule.lessons = lessonIds;
        await courseModule.save();

        // Use the shared utility to recalculate module status
        await recalculateModuleStatus(courseModule._id.toString());

        moduleIds.push(courseModule._id);
      }

      course.modules = moduleIds;
    }

    await course.save();

    const updatedCourse = await Course.findById(courseId).populate({
      path: "modules",
      populate: {
        path: "lessons",
        model: "Lesson",
      },
    });

    return NextResponse.json({
      course: updatedCourse && serializeSyllabusCourse(updatedCourse),
    });
  } catch (error) {
    captureException(error, { operation: "Update syllabus error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ courseId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { courseId } = await params;

    const invalidId = validateObjectId(courseId, "course ID");
    if (invalidId) return invalidId;

    await dbConnect();

    const deletedAt = new Date();
    const course = await Course.findOneAndUpdate(
      { _id: courseId, owner: user.userId },
      { $set: { deletedAt } },
      { returnDocument: "after" }
    );

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    cache.invalidate(`course:${courseId}`);
    cache.invalidatePrefix("courses:published");
    cache.invalidatePrefix("catalog:published");

    const autoPurgeEnabled = isAutoPurgeEnabled();
    return NextResponse.json({
      message: "Course deleted successfully",
      deletedAt,
      autoPurgeEnabled,
      ...(autoPurgeEnabled ? { purgeAt: getPurgeDate(deletedAt) } : {}),
    });
  } catch (error) {
    captureException(error, { operation: "Delete course error" });
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
