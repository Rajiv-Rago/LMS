import mongoose from "mongoose";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestModule,
  createTestEnrollment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { PATCH as MARK } from "@/app/api/courses/[id]/modules/[moduleId]/lessons/[lessonId]/progress/route";
import { GET as GET_PROGRESS } from "@/app/api/courses/[id]/progress/route";
import { GET as GET_LEARNING } from "@/app/api/courses/learning/route";
import {
  PATCH as EDIT_LESSON,
  DELETE as DELETE_LESSON,
  GET as GET_LESSON,
} from "@/app/api/courses/[id]/modules/[moduleId]/lessons/[lessonId]/route";
import { DELETE as DELETE_MODULE } from "@/app/api/courses/[id]/modules/[moduleId]/route";
import { PATCH as EDIT_SYLLABUS } from "@/app/api/courses/ai/[courseId]/syllabus/route";
import { DELETE as LEAVE } from "@/app/api/courses/[id]/enroll/route";
import { GET as GET_COURSE, DELETE as TRASH_COURSE } from "@/app/api/courses/[id]/route";
import { PATCH as RESTORE_COURSE } from "@/app/api/courses/trash/route";
import { GET as EXPORT } from "@/app/api/users/me/export/route";
import { DELETE as DELETE_ACCOUNT } from "@/app/api/users/me/delete/route";
import { Course, Lesson, LessonProgress } from "@/lib/models";
import { purgeCourse } from "@/lib/courseTrash";
import type { CourseProgress } from "@/lib/courseProgress";

beforeAll(async () => {
  await connectTestDb();
  await LessonProgress.init();
}, 30000);

afterEach(async () => {
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

type Id = mongoose.Types.ObjectId;

async function addLesson(moduleId: Id, order: number, isPublished = true) {
  return Lesson.create({ title: `Lesson ${order}`, module: moduleId, order, isPublished });
}

/** A course with two published lessons, one draft lesson and one draft module. */
async function setup(accessLevel: "restricted" | "published" = "published") {
  const owner = await createTestUser({ name: "Owner" });
  const { course } = await createTestCourse(owner.user._id, {
    owner: owner.user._id,
    accessLevel,
  });
  const { module } = await createTestModule(course._id, { isPublished: true });
  const { module: draftModule } = await createTestModule(course._id, { order: 1 });
  const first = await addLesson(module._id, 0);
  const second = await addLesson(module._id, 1);
  const draft = await addLesson(module._id, 2, false);
  const hidden = await addLesson(draftModule._id, 0);
  return { owner, course, module, draftModule, first, second, draft, hidden };
}

type Setup = Awaited<ReturnType<typeof setup>>;
type Marked = { lessonId: string; done: boolean; completedAt: string | null; progress: CourseProgress };

function lessonParams(s: Setup, lessonId: Id, moduleId: Id = s.module._id, courseId: Id = s.course._id) {
  return {
    params: Promise.resolve({
      id: courseId.toString(),
      moduleId: moduleId.toString(),
      lessonId: lessonId.toString(),
    }),
  };
}

async function mark(
  s: Setup,
  token: string | undefined,
  lessonId: Id,
  body: Record<string, unknown> = { done: true },
  moduleId?: Id,
  courseId?: Id
) {
  return parseResponse<Marked>(
    await MARK(
      buildRequest("PATCH", "/progress", { token, body }),
      lessonParams(s, lessonId, moduleId, courseId)
    )
  );
}

async function progressOf(s: Setup, token?: string) {
  return parseResponse<CourseProgress>(
    await GET_PROGRESS(buildRequest("GET", "/progress", { token }), {
      params: Promise.resolve({ id: s.course._id.toString() }),
    })
  );
}

type Learning = {
  courses: Array<{
    _id: string;
    relation: string;
    instructor: { name: string };
    moduleCount: number;
    lessonCount: number;
    progress: CourseProgress;
  }>;
  pagination: { page: number; limit: number; total: number; pages: number };
};

async function learning(token?: string, searchParams?: Record<string, string>) {
  return parseResponse<Learning>(
    await GET_LEARNING(buildRequest("GET", "/api/courses/learning", { token, searchParams }))
  );
}

describe("marking lessons", () => {
  it("lets the owner mark and undo in their own course without enrolling", async () => {
    const s = await setup("restricted");
    const marked = await mark(s, s.owner.token, s.first._id);
    expect(marked.status).toBe(200);
    expect(marked.data).toMatchObject({
      lessonId: s.first._id.toString(),
      done: true,
      progress: { completedCount: 1, totalCount: 2, percent: 50, isComplete: false },
    });
    expect(marked.data.completedAt).toEqual(expect.any(String));

    const undone = await mark(s, s.owner.token, s.first._id, { done: false });
    expect(undone.data).toMatchObject({ done: false, completedAt: null, progress: { completedCount: 0 } });
  });

  it("keeps the first time a lesson was marked done", async () => {
    const s = await setup();
    const once = await mark(s, s.owner.token, s.first._id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const again = await mark(s, s.owner.token, s.first._id);
    expect(again.data.completedAt).toBe(once.data.completedAt);
  });

  it("creates no record when undoing a lesson that was never touched", async () => {
    const s = await setup();
    const result = await mark(s, s.owner.token, s.first._id, { done: false });
    expect(result.data).toMatchObject({ done: false, completedAt: null });
    expect(await LessonProgress.countDocuments()).toBe(0);
  });

  it("works for enrolled and shared users and for any reader of a published course", async () => {
    const s = await setup("restricted");
    const enrolled = await createTestUser();
    await createTestEnrollment(s.course._id, enrolled.user._id);
    const shared = await createTestUser();
    await Course.updateOne({ _id: s.course._id }, { $set: { sharedWith: [shared.user._id] } });
    const stranger = await createTestUser();

    expect((await mark(s, enrolled.token, s.first._id)).status).toBe(200);
    expect((await mark(s, shared.token, s.first._id)).status).toBe(200);
    expect((await mark(s, stranger.token, s.first._id)).status).toBe(404);
    expect((await progressOf(s, stranger.token)).status).toBe(404);

    await Course.updateOne({ _id: s.course._id }, { accessLevel: "published" });
    expect((await mark(s, stranger.token, s.first._id)).status).toBe(200);
  });

  it("refuses signed-out visitors, missing CSRF header and empty bodies", async () => {
    const s = await setup();
    expect((await mark(s, undefined, s.first._id)).status).toBe(401);
    expect((await progressOf(s)).status).toBe(401);
    expect((await learning()).status).toBe(401);
    expect((await mark(s, s.owner.token, s.first._id, {})).status).toBe(400);
    expect((await mark(s, s.owner.token, s.first._id, { visited: false })).status).toBe(400);

    const request = buildRequest("PATCH", "/progress", { token: s.owner.token, body: { done: true } });
    request.headers.delete("x-requested-with");
    expect((await MARK(request, lessonParams(s, s.first._id))).status).toBe(403);
    expect(await LessonProgress.countDocuments()).toBe(0);
  });

  it("refuses drafts and lessons or modules from another course", async () => {
    const s = await setup();
    const other = await setup();
    const token = s.owner.token;

    expect((await mark(s, token, s.draft._id)).status).toBe(404);
    expect((await mark(s, token, s.hidden._id, { done: true }, s.draftModule._id)).status).toBe(404);
    expect((await mark(s, token, other.first._id)).status).toBe(404);
    expect((await mark(s, token, other.first._id, { done: true }, other.module._id)).status).toBe(404);
    expect(await LessonProgress.countDocuments()).toBe(0);
  });

  it("allows only one record per user and lesson", async () => {
    const record = {
      user: new mongoose.Types.ObjectId(),
      course: new mongoose.Types.ObjectId(),
      lesson: new mongoose.Types.ObjectId(),
    };
    await LessonProgress.create(record);
    await expect(LessonProgress.create(record)).rejects.toMatchObject({ code: 11000 });
  });

  it("survives concurrent marks with a single record", async () => {
    const s = await setup();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        mark(s, s.owner.token, s.first._id, i % 2 ? { done: true } : { visited: true })
      )
    );
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(await LessonProgress.countDocuments()).toBe(1);
  });
});

describe("continue and course changes", () => {
  it("continues from the last visited lesson", async () => {
    const s = await setup();
    await mark(s, s.owner.token, s.second._id, { visited: true });
    const { data } = await progressOf(s, s.owner.token);
    expect(data.continueLesson).toEqual({
      moduleId: s.module._id.toString(),
      lessonId: s.second._id.toString(),
      title: "Lesson 1",
    });
    expect(data.lastVisitedAt).toEqual(expect.any(String));
  });

  it("keeps the mark when a lesson is edited, and brings it back after republishing", async () => {
    const s = await setup();
    await mark(s, s.owner.token, s.first._id);
    const edit = (body: Record<string, unknown>) =>
      EDIT_LESSON(
        buildRequest("PATCH", "/lesson", { token: s.owner.token, body }),
        lessonParams(s, s.first._id)
      );

    await edit({ content: "Rewritten", isPublished: false });
    expect((await progressOf(s, s.owner.token)).data).toMatchObject({ completedCount: 0, totalCount: 1 });
    await edit({ isPublished: true });
    expect((await progressOf(s, s.owner.token)).data).toMatchObject({ completedCount: 1, totalCount: 2 });
  });

  it.each(["lesson", "module", "syllabus lesson", "syllabus module"])(
    "removes progress when deleting a %s",
    async (kind) => {
      const s = await setup();
      const { module: otherModule } = await createTestModule(s.course._id, {
        order: 2,
        isPublished: true,
      });
      const survivor = await addLesson(otherModule._id, 0);
      const learner = await createTestUser();
      const token = s.owner.token;
      await mark(s, token, s.first._id);
      expect((await mark(s, learner.token, survivor._id, { done: true }, otherModule._id)).status).toBe(200);

      if (kind === "lesson") {
        await DELETE_LESSON(buildRequest("DELETE", "/lesson", { token }), lessonParams(s, s.first._id));
      } else if (kind === "module") {
        await DELETE_MODULE(buildRequest("DELETE", "/module", { token }), {
          params: Promise.resolve({ id: s.course._id.toString(), moduleId: s.module._id.toString() }),
        });
      } else {
        const keep = (mod: { _id: Id }, order: number, lessons: Array<{ _id: Id; order: number }>) => ({
          _id: mod._id.toString(),
          title: "Kept",
          order,
          lessons: lessons.map((l) => ({ _id: l._id.toString(), title: "Kept", lessonOutline: "Outline", order: l.order })),
        });
        // Each case deletes through one path only: a lesson, or a whole module
        const modules =
          kind === "syllabus module"
            ? [keep(s.draftModule, 1, [s.hidden]), keep(otherModule, 2, [survivor])]
            : [
                keep(s.module, 0, [s.second, s.draft]),
                keep(s.draftModule, 1, [s.hidden]),
                keep(otherModule, 2, [survivor]),
              ];
        const response = await EDIT_SYLLABUS(
          buildRequest("PATCH", "/syllabus", { token, body: { modules } }),
          { params: Promise.resolve({ courseId: s.course._id.toString() }) }
        );
        expect(response.status).toBe(200);
      }

      expect(await Lesson.exists({ _id: s.first._id })).toBeNull();
      const left = await LessonProgress.find().lean();
      expect(left.map((r) => [String(r.user), String(r.lesson)])).toEqual([
        [learner.user._id.toString(), survivor._id.toString()],
      ]);
      expect((await progressOf(s, token)).data.completedCount).toBe(0);
    }
  );

  it.each(["unpublished", "deleted"])(
    "continues from an earlier visit when the last visited lesson was since %s",
    async (change) => {
      const s = await setup();
      const third = await addLesson(s.module._id, 3);
      const token = s.owner.token;
      await mark(s, token, s.second._id, { visited: true });
      await new Promise((resolve) => setTimeout(resolve, 10));
      await mark(s, token, third._id, { visited: true });
      expect((await progressOf(s, token)).data.continueLesson?.lessonId).toBe(third._id.toString());

      const response =
        change === "deleted"
          ? await DELETE_LESSON(buildRequest("DELETE", "/lesson", { token }), lessonParams(s, third._id))
          : await EDIT_LESSON(
              buildRequest("PATCH", "/lesson", { token, body: { isPublished: false } }),
              lessonParams(s, third._id)
            );
      expect(response.status).toBe(200);

      // The second lesson, not the first one, which was never visited
      expect((await progressOf(s, token)).data.continueLesson?.lessonId).toBe(s.second._id.toString());
    }
  );

  it("keeps progress when a learner leaves a course", async () => {
    const s = await setup("restricted");
    const learner = await createTestUser();
    await createTestEnrollment(s.course._id, learner.user._id);
    await mark(s, learner.token, s.first._id);
    await LEAVE(buildRequest("DELETE", "/enroll", { token: learner.token }), {
      params: Promise.resolve({ id: s.course._id.toString() }),
    });
    expect(await LessonProgress.countDocuments({ user: learner.user._id })).toBe(1);
  });
});

describe("privacy, export, deletion and purge", () => {
  it("never shows one person's progress to another, editors and admins included", async () => {
    const s = await setup();
    const learner = await createTestUser();
    const other = await createTestUser();
    const admin = await createTestUser({ role: "admin" });
    await mark(s, learner.token, s.first._id);

    for (const token of [other.token, s.owner.token, admin.token]) {
      expect((await progressOf(s, token)).data).toMatchObject({
        completedLessonIds: [],
        lastVisitedAt: null,
      });
      const lessonResponse = await GET_LESSON(
        buildRequest("GET", "/lesson", { token }),
        lessonParams(s, s.first._id)
      );
      const courseResponse = await GET_COURSE(buildRequest("GET", "/course", { token }), {
        params: Promise.resolve({ id: s.course._id.toString() }),
      });
      const body = (await lessonResponse.text()) + (await courseResponse.text());
      expect(body).not.toContain("completedAt");
    }
    expect((await learning(s.owner.token)).data.courses[0].progress.completedCount).toBe(0);
    expect((await mark(s, other.token, s.first._id, { done: false })).status).toBe(200);
    expect((await progressOf(s, learner.token)).data.completedCount).toBe(1);
  });

  it("exports only the user's own progress and removes it with the account", async () => {
    const s = await setup();
    const learner = await createTestUser({ password: "password123" });
    await mark(s, learner.token, s.first._id, { done: true, visited: true });
    await mark(s, s.owner.token, s.second._id);

    const exported = await EXPORT(buildRequest("GET", "/export", { token: learner.token }));
    expect((await exported.json()).lessonProgress).toEqual([
      {
        course: s.course._id.toString(),
        lesson: s.first._id.toString(),
        completedAt: expect.any(String),
        lastVisitedAt: expect.any(String),
      },
    ]);

    // buildRequest sends no body with DELETE
    const request = buildRequest("DELETE", "/delete", { token: learner.token });
    request.json = async () => ({ password: "password123" });
    expect((await DELETE_ACCOUNT(request)).status).toBe(200);
    expect(await LessonProgress.countDocuments({ user: learner.user._id })).toBe(0);
    expect(await LessonProgress.countDocuments({ user: s.owner.user._id })).toBe(1);
  });

  it("removes a course's progress only when the trashed course is purged", async () => {
    const s = await setup();
    const kept = await setup();
    await mark(s, s.owner.token, s.first._id);
    await mark(kept, kept.owner.token, kept.first._id);
    await Course.updateOne({ _id: s.course._id }, { deletedAt: new Date(Date.now() - 86_400_000) });
    expect(await LessonProgress.countDocuments()).toBe(2);

    expect((await purgeCourse(s.course._id)).purged).toBe(true);
    expect(await LessonProgress.countDocuments()).toBe(1);
  });
});

describe("trashed and moderation-removed courses", () => {
  const listed = async (token: string) => (await learning(token)).data.courses.map((c) => c._id);

  it("hides a trashed course from all three progress routes until it is restored", async () => {
    const s = await setup();
    const learner = await createTestUser();
    const stranger = await createTestUser();
    await createTestEnrollment(s.course._id, learner.user._id);
    await mark(s, learner.token, s.first._id);
    const courseId = s.course._id.toString();

    const trashed = await TRASH_COURSE(buildRequest("DELETE", "/course", { token: s.owner.token }), {
      params: Promise.resolve({ id: courseId }),
    });
    expect(trashed.status).toBe(200);
    for (const token of [s.owner.token, learner.token, stranger.token]) {
      expect((await progressOf(s, token)).status).toBe(404);
      expect((await mark(s, token, s.second._id)).status).toBe(404);
      expect(await listed(token)).toEqual([]);
    }
    expect(await LessonProgress.countDocuments()).toBe(1);

    const restored = await RESTORE_COURSE(
      buildRequest("PATCH", "/api/courses/trash", { token: s.owner.token, body: { courseId } })
    );
    expect(restored.status).toBe(200);
    expect((await progressOf(s, learner.token)).data.completedCount).toBe(1);
    expect(await listed(learner.token)).toEqual([courseId]);
    expect((await progressOf(s, stranger.token)).data.completedCount).toBe(0);
  });

  it("keeps a moderation-removed course for members only", async () => {
    const s = await setup();
    const learner = await createTestUser();
    const stranger = await createTestUser();
    await createTestEnrollment(s.course._id, learner.user._id);
    await mark(s, stranger.token, s.first._id);
    await Course.updateOne({ _id: s.course._id }, { moderationRemovedAt: new Date() });

    expect((await progressOf(s, stranger.token)).status).toBe(404);
    expect((await mark(s, stranger.token, s.second._id)).status).toBe(404);
    expect(await listed(stranger.token)).toEqual([]);
    for (const token of [s.owner.token, learner.token]) {
      expect((await mark(s, token, s.first._id)).status).toBe(200);
      expect((await progressOf(s, token)).data.completedCount).toBe(1);
      expect(await listed(token)).toEqual([s.course._id.toString()]);
    }
  });
});

describe("GET /api/courses/learning", () => {
  it("lists created and joined courses once, without trashed or shared-only ones", async () => {
    const s = await setup("restricted");
    const me = await createTestUser();
    const { course: own } = await createTestCourse(me.user._id, { owner: me.user._id });
    await createTestEnrollment(own._id, me.user._id);
    await createTestEnrollment(s.course._id, me.user._id);
    const { course: trashed } = await createTestCourse(me.user._id);
    await Course.updateOne({ _id: trashed._id }, { deletedAt: new Date() });
    await createTestCourse(s.owner.user._id, { accessLevel: "published" });
    const { course: shared } = await createTestCourse(s.owner.user._id);
    await Course.updateOne({ _id: shared._id }, { $set: { sharedWith: [me.user._id] } });

    const { data } = await learning(me.token);
    expect(data.pagination).toEqual({ page: 1, limit: 10, total: 2, pages: 1 });
    expect(data.courses.map((c) => [c._id, c.relation])).toEqual([
      [own._id.toString(), "created"],
      [s.course._id.toString(), "joined"],
    ]);
    // A joined learner's counts leave out drafts; restriction and moderation don't remove access
    expect(data.courses[1]).toMatchObject({
      instructor: { name: "Owner" },
      moduleCount: 1,
      lessonCount: 2,
      progress: { totalCount: 2 },
    });
    await Course.updateOne({ _id: s.course._id }, { moderationRemovedAt: new Date() });
    expect((await learning(me.token)).data.pagination.total).toBe(2);

    const mine = (await learning(s.owner.token)).data.courses.find((c) => c._id === s.course._id.toString());
    expect(mine).toMatchObject({ moduleCount: 2, lessonCount: 4, progress: { totalCount: 2 } });
  });

  it("sorts by last visit then newest, and pages without repeats", async () => {
    const s = await setup();
    const me = await createTestUser();
    await createTestEnrollment(s.course._id, me.user._id);
    const { course: older } = await createTestCourse(me.user._id);
    const { course: newer } = await createTestCourse(me.user._id);
    await mark(s, me.token, s.first._id, { visited: true });

    const expected = [s.course, newer, older].map((c) => c._id.toString());
    const pages = await Promise.all(
      ["1", "2", "3"].map((page) => learning(me.token, { page, limit: "1" }))
    );
    expect(pages.map((p) => p.data.courses[0]._id)).toEqual(expected);
  });

  it("uses the same number of queries however many courses are on the page", async () => {
    const me = await createTestUser();
    const count = async () => {
      let queries = 0;
      mongoose.set("debug", () => queries++);
      await learning(me.token);
      mongoose.set("debug", false);
      return queries;
    };
    const addCourse = async () => {
      const { course } = await createTestCourse(me.user._id);
      const { module } = await createTestModule(course._id, { isPublished: true });
      await addLesson(module._id, 0);
    };

    await addCourse();
    const one = await count();
    await addCourse();
    await addCourse();
    expect(await count()).toBe(one);
  });
});
