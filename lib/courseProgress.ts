/** The one calculation of a learner's progress through a course. No database access. */

type Id = { toString(): string };

export interface ProgressLesson {
  _id: Id;
  title: string;
  order: number;
  isPublished: boolean;
}

export interface ProgressModule {
  _id: Id;
  order: number;
  isPublished: boolean;
  lessons: ProgressLesson[];
}

export interface ProgressRecord {
  lesson: Id;
  completedAt?: Date | null;
  lastVisitedAt?: Date | null;
}

export interface CourseProgress {
  completedLessonIds: string[];
  completedCount: number;
  totalCount: number;
  percent: number;
  isComplete: boolean;
  continueLesson: { moduleId: string; lessonId: string; title: string } | null;
  lastVisitedAt: string | null;
}

function byPosition(a: { _id: Id; order: number }, b: { _id: Id; order: number }): number {
  return a.order - b.order || a._id.toString().localeCompare(b._id.toString());
}

/** `records` must hold one learner's records for this course only. */
export function computeCourseProgress(
  modules: ProgressModule[],
  records: ProgressRecord[]
): CourseProgress {
  // Only published lessons in published modules count, in module then lesson order
  const lessons = modules
    .filter((m) => m.isPublished)
    .sort(byPosition)
    .flatMap((m) =>
      m.lessons
        .filter((l) => l.isPublished)
        .sort(byPosition)
        .map((l) => ({
          moduleId: m._id.toString(),
          lessonId: l._id.toString(),
          title: l.title,
        }))
    );
  const byLesson = new Map(records.map((r) => [r.lesson.toString(), r]));
  const isDone = (lessonId: string) => Boolean(byLesson.get(lessonId)?.completedAt);
  const visitedAt = (lessonId: string) =>
    byLesson.get(lessonId)?.lastVisitedAt?.getTime() ?? 0;

  const completedLessonIds = lessons.map((l) => l.lessonId).filter(isDone);
  const completedCount = completedLessonIds.length;
  const totalCount = lessons.length;
  const isComplete = totalCount > 0 && completedCount === totalCount;

  // Start at the last visited lesson that still counts, else at the beginning,
  // and wrap round to find the first lesson not done.
  let start = 0;
  lessons.forEach((l, index) => {
    if (visitedAt(l.lessonId) > visitedAt(lessons[start].lessonId)) start = index;
  });
  const continueLesson =
    [...lessons.slice(start), ...lessons.slice(0, start)].find((l) => !isDone(l.lessonId)) ??
    null;

  const lastVisit = Math.max(0, ...records.map((r) => r.lastVisitedAt?.getTime() ?? 0));

  return {
    completedLessonIds,
    completedCount,
    totalCount,
    // Rounded down, so 100 means complete
    percent: totalCount ? Math.floor((completedCount * 100) / totalCount) : 0,
    isComplete,
    continueLesson,
    lastVisitedAt: lastVisit ? new Date(lastVisit).toISOString() : null,
  };
}
