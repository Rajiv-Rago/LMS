import type { Types } from "mongoose";
import { Lesson, LessonProgress, Module } from "@/lib/models";
import {
  computeCourseProgress,
  type CourseProgress,
  type ProgressModule,
} from "@/lib/courseProgress";

type CourseId = Types.ObjectId | string;

/** Modules and lesson headings of several courses, in two queries. */
export async function loadCourseOutlines(
  courseIds: CourseId[]
): Promise<Map<string, ProgressModule[]>> {
  const modules = await Module.find({ course: { $in: courseIds } })
    .select("course order isPublished")
    .lean();
  const lessons = await Lesson.find({ module: { $in: modules.map((m) => m._id) } })
    .select("module title order isPublished")
    .lean();

  const byModule = new Map<string, ProgressModule["lessons"]>();
  for (const lesson of lessons) {
    const key = lesson.module.toString();
    if (!byModule.has(key)) byModule.set(key, []);
    byModule.get(key)!.push(lesson);
  }

  const byCourse = new Map<string, ProgressModule[]>();
  for (const mod of modules) {
    const key = mod.course.toString();
    if (!byCourse.has(key)) byCourse.set(key, []);
    byCourse.get(key)!.push({ ...mod, lessons: byModule.get(mod._id.toString()) ?? [] });
  }
  return byCourse;
}

/** One learner's progress in one course. */
export async function loadCourseProgress(
  userId: string,
  courseId: CourseId
): Promise<CourseProgress> {
  const [outlines, records] = await Promise.all([
    loadCourseOutlines([courseId]),
    LessonProgress.find({ user: userId, course: courseId }).lean(),
  ]);
  return computeCourseProgress(outlines.get(courseId.toString()) ?? [], records);
}
