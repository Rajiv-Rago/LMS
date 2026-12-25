import { computeCourseProgress, type ProgressModule, type ProgressRecord } from "./courseProgress";

const lesson = (id: string, order: number, isPublished = true) => ({
  _id: id,
  title: `Lesson ${id}`,
  order,
  isPublished,
});

// Given out of order on purpose: module order comes first, then lesson order
const modules: ProgressModule[] = [
  { _id: "m2", order: 1, isPublished: true, lessons: [lesson("c", 0), lesson("d", 1)] },
  { _id: "m1", order: 0, isPublished: true, lessons: [lesson("b", 1), lesson("a", 0)] },
];

const done = (id: string): ProgressRecord => ({ lesson: id, completedAt: new Date(1000) });
const visited = (id: string, at: number, isDone = false): ProgressRecord => ({
  lesson: id,
  lastVisitedAt: new Date(at),
  ...(isDone && { completedAt: new Date(1000) }),
});
const next = (records: ProgressRecord[]) =>
  computeCourseProgress(modules, records).continueLesson?.lessonId;

describe("computeCourseProgress", () => {
  it("starts at the first lesson not done when nothing was visited", () => {
    expect(next([])).toBe("a");
    expect(next([done("a"), done("c")])).toBe("b");
  });

  it("continues from the last visited lesson, including that lesson if not done", () => {
    expect(next([visited("a", 1), visited("c", 2)])).toBe("c");
    expect(next([visited("b", 2, true), visited("d", 1)])).toBe("c");
  });

  it("looks again from the beginning when nothing is left after the last visit", () => {
    expect(next([visited("d", 1, true), done("a")])).toBe("b");
  });

  it("is complete only when every published lesson is done", () => {
    const all = computeCourseProgress(modules, ["a", "b", "c", "d"].map(done));
    expect(all).toMatchObject({
      completedLessonIds: ["a", "b", "c", "d"],
      completedCount: 4,
      totalCount: 4,
      percent: 100,
      isComplete: true,
      continueLesson: null,
    });
    expect(computeCourseProgress(modules, ["a", "b", "c"].map(done))).toMatchObject({
      percent: 75,
      isComplete: false,
    });
  });

  it("never rounds an unfinished course up to 100 percent", () => {
    const lessons = Array.from({ length: 300 }, (_, i) => lesson(`l${i}`, i));
    const big = [{ _id: "m", order: 0, isPublished: true, lessons }];
    const progress = computeCourseProgress(big, lessons.slice(1).map((l) => done(l._id)));
    expect(progress.percent).toBe(99);
  });

  it("is not complete when there is no published lesson", () => {
    expect(computeCourseProgress([], [])).toEqual({
      completedLessonIds: [],
      completedCount: 0,
      totalCount: 0,
      percent: 0,
      isComplete: false,
      continueLesson: null,
      lastVisitedAt: null,
    });
  });

  it("ignores unpublished lessons and modules in both numbers, and keeps their marks", () => {
    const drafts: ProgressModule[] = [
      { _id: "m1", order: 0, isPublished: true, lessons: [lesson("a", 0), lesson("b", 1, false)] },
      { _id: "m2", order: 1, isPublished: false, lessons: [lesson("c", 0)] },
    ];
    const records = [done("a"), done("b"), visited("c", 5000, true)];
    expect(computeCourseProgress(drafts, records)).toMatchObject({
      completedLessonIds: ["a"],
      completedCount: 1,
      totalCount: 1,
      isComplete: true,
      lastVisitedAt: new Date(5000).toISOString(),
    });
    expect(computeCourseProgress(modules, records).completedLessonIds).toEqual(["a", "b", "c"]);
  });
});
