import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestModule,
  createTestEnrollment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import Course from "@/lib/models/Course";
import Module from "@/lib/models/Module";
import Lesson from "@/lib/models/Lesson";
import Enrollment from "@/lib/models/Enrollment";
import Report from "@/lib/models/Report";
import * as cache from "@/lib/cache";
import { GET as listCourses } from "@/app/api/courses/route";
import { GET as getCourse } from "@/app/api/courses/[id]/route";
import { GET as listModules } from "@/app/api/courses/[id]/modules/route";
import {
  GET as getModule,
  PATCH as patchModule,
  DELETE as deleteModule,
} from "@/app/api/courses/[id]/modules/[moduleId]/route";
import {
  GET as listLessons,
  POST as createLesson,
} from "@/app/api/courses/[id]/modules/[moduleId]/lessons/route";
import {
  GET as getLesson,
  PATCH as patchLesson,
  DELETE as deleteLesson,
} from "@/app/api/courses/[id]/modules/[moduleId]/lessons/[lessonId]/route";
import { POST as enrollCourse } from "@/app/api/courses/[id]/enroll/route";
import { POST as reportCourse } from "@/app/api/courses/[id]/report/route";
import { generateMetadata } from "@/app/(public)/courses/[id]/page";
import OGImage from "@/app/(public)/courses/[id]/opengraph-image";

jest.mock("next/og", () => ({
  ImageResponse: jest.fn((element: unknown, options: unknown) => ({
    element,
    options,
  })),
}));

const EDITOR_ONLY_LESSON_FIELDS = [
  "aiContext",
  "previousContent",
  "previousKeyTakeaways",
  "previousSources",
  "previousLearningResources",
  "generationConfig",
  "lessonOutline",
  "resourceRefreshStartedAt",
] as const;

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
  cache.invalidatePrefix("courses:");
  cache.invalidatePrefix("catalog:");
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

async function createFullLesson(
  moduleId: string,
  overrides: Partial<{
    title: string;
    isPublished: boolean;
    order: number;
  }> = {}
) {
  const lesson = await Lesson.create({
    title: overrides.title ?? "Rich Lesson",
    module: moduleId,
    contentType: "text",
    content: "Visible lesson content",
    order: overrides.order ?? 0,
    isPublished: overrides.isPublished ?? true,
    aiContext: "SECRET_AI_CONTEXT_PROMPT",
    previousContent: "SECRET_PREVIOUS_CONTENT",
    previousKeyTakeaways: ["SECRET_PREVIOUS_TAKEAWAY"],
    previousSources: [{ title: "Secret Prev Source", url: "https://example.com/prev" }],
    previousLearningResources: [
      {
        title: "Secret Prev Resource",
        url: "https://example.com/prev-res",
        description: "Hidden previous resource",
        type: "tutorial",
      },
    ],
    generationConfig: { provider: "openai", model: "gpt-4o" },
    lessonOutline: "SECRET_LESSON_OUTLINE",
    resourceRefreshStartedAt: new Date("2025-01-01T00:00:00Z"),
    generationStatus: "completed",
    keyTakeaways: ["Public takeaway"],
    sources: [{ title: "Public Source", url: "https://example.com/src" }],
    learningResources: [
      {
        title: "Public Resource",
        url: "https://example.com/res",
        description: "Visible resource",
        type: "tutorial",
      },
    ],
  });

  await Module.findByIdAndUpdate(moduleId, { $push: { lessons: lesson._id } });
  return lesson;
}

let setupSeq = 0;

async function setupAudiencesAndCourse(courseOverrides: {
  accessLevel?: "restricted" | "unlisted" | "published";
  moderationRemovedAt?: Date;
  title?: string;
} = {}) {
  const seq = ++setupSeq;
  const instructorEmail = `instructor-private-${seq}@example.com`;
  const instructor = await createTestUser({
    role: "user",
    name: "Instructor Name",
    email: instructorEmail,
  });
  const owner = await createTestUser({
    role: "user",
    name: "Owner Name",
    email: `owner-private-${seq}@example.com`,
  });
  const admin = await createTestUser({
    role: "admin",
    name: "Admin Name",
    email: `admin-private-${seq}@example.com`,
  });
  const enrolled = await createTestUser({
    role: "user",
    name: "Enrolled Student",
    email: `enrolled-${seq}@example.com`,
  });
  const shared = await createTestUser({
    role: "user",
    name: "Shared User",
    email: `shared-${seq}@example.com`,
  });
  const unrelated = await createTestUser({
    role: "user",
    name: "Unrelated User",
    email: `unrelated-${seq}@example.com`,
  });

  const { course } = await createTestCourse(instructor.user._id, {
    title: courseOverrides.title ?? "Course Title",
    accessLevel: courseOverrides.accessLevel ?? "published",
    owner: owner.user._id,
    moderationRemovedAt: courseOverrides.moderationRemovedAt,
  });

  await Course.findByIdAndUpdate(course._id, {
    $set: {
      enrolledStudents: [enrolled.user._id],
      sharedWith: [shared.user._id],
      syllabusPrompt: "PRIVATE_SYLLABUS_PROMPT",
      learnerProfile: { goals: ["PRIVATE_GOAL"] },
      enrolledCount: 1,
    },
  });
  await createTestEnrollment(course._id, enrolled.user._id);

  const { module: pubMod } = await createTestModule(course._id, {
    title: "Published Module",
    isPublished: true,
    order: 0,
  });
  const { module: unpubMod } = await createTestModule(course._id, {
    title: "Unpublished Module",
    isPublished: false,
    order: 1,
  });

  const pubLessonInPubMod = await createFullLesson(pubMod._id.toString(), {
    title: "Published Lesson in Published Module",
    isPublished: true,
    order: 0,
  });
  const unpubLessonInPubMod = await createFullLesson(pubMod._id.toString(), {
    title: "Unpublished Lesson in Published Module",
    isPublished: false,
    order: 1,
  });
  const pubLessonInUnpubMod = await createFullLesson(unpubMod._id.toString(), {
    title: "Published Lesson in Unpublished Module",
    isPublished: true,
    order: 0,
  });
  const unpubLessonInUnpubMod = await createFullLesson(unpubMod._id.toString(), {
    title: "Unpublished Lesson in Unpublished Module",
    isPublished: false,
    order: 1,
  });

  return {
    instructor,
    instructorEmail,
    owner,
    admin,
    enrolled,
    shared,
    unrelated,
    course,
    pubMod,
    unpubMod,
    pubLessonInPubMod,
    unpubLessonInPubMod,
    pubLessonInUnpubMod,
    unpubLessonInUnpubMod,
  };
}

describe("Access-control hardening for courses, modules, lessons, enroll, report, metadata", () => {
  describe("Requirement 1: canView enforced on all module and lesson reads (including user === null)", () => {
    it.each([
      { label: "restricted course", overrides: { accessLevel: "restricted" as const } },
      {
        label: "moderation-removed published course",
        overrides: { accessLevel: "published" as const, moderationRemovedAt: new Date() },
      },
    ])("blocks signed-out and unrelated users with 404 on $label", async ({ overrides }) => {
      const ctx = await setupAudiencesAndCourse(overrides);
      const cid = ctx.course._id.toString();
      const mid = ctx.pubMod._id.toString();
      const lid = ctx.pubLessonInPubMod._id.toString();

      for (const token of [undefined, ctx.unrelated.token]) {
        const opts = token ? { token } : {};

        expect(
          (await getCourse(buildRequest("GET", `/api/courses/${cid}`, opts), {
            params: Promise.resolve({ id: cid }),
          })).status
        ).toBe(404);

        expect(
          (await listModules(buildRequest("GET", `/api/courses/${cid}/modules`, opts), {
            params: Promise.resolve({ id: cid }),
          })).status
        ).toBe(404);

        expect(
          (await getModule(buildRequest("GET", `/api/courses/${cid}/modules/${mid}`, opts), {
            params: Promise.resolve({ id: cid, moduleId: mid }),
          })).status
        ).toBe(404);

        expect(
          (await listLessons(buildRequest("GET", `/api/courses/${cid}/modules/${mid}/lessons`, opts), {
            params: Promise.resolve({ id: cid, moduleId: mid }),
          })).status
        ).toBe(404);

        expect(
          (await getLesson(
            buildRequest("GET", `/api/courses/${cid}/modules/${mid}/lessons/${lid}`, opts),
            { params: Promise.resolve({ id: cid, moduleId: mid, lessonId: lid }) }
          )).status
        ).toBe(404);
      }

      // Enrolled, shared-with, and editors (instructor, owner, admin) can view published content
      for (const actor of [ctx.enrolled, ctx.shared, ctx.instructor, ctx.owner, ctx.admin]) {
        const opts = { token: actor.token };
        expect(
          (await listModules(buildRequest("GET", `/api/courses/${cid}/modules`, opts), {
            params: Promise.resolve({ id: cid }),
          })).status
        ).toBe(200);
        expect(
          (await getModule(buildRequest("GET", `/api/courses/${cid}/modules/${mid}`, opts), {
            params: Promise.resolve({ id: cid, moduleId: mid }),
          })).status
        ).toBe(200);
        expect(
          (await listLessons(buildRequest("GET", `/api/courses/${cid}/modules/${mid}/lessons`, opts), {
            params: Promise.resolve({ id: cid, moduleId: mid }),
          })).status
        ).toBe(200);
        expect(
          (await getLesson(
            buildRequest("GET", `/api/courses/${cid}/modules/${mid}/lessons/${lid}`, opts),
            { params: Promise.resolve({ id: cid, moduleId: mid, lessonId: lid }) }
          )).status
        ).toBe(200);
      }
    });
  });

  describe("Requirement 2: Published-only modules and lessons for non-editors across all endpoints", () => {
    it("filters unpublished modules and lessons for signed-out, unrelated, enrolled, and shared-with users while keeping them for editors", async () => {
      const ctx = await setupAudiencesAndCourse({ accessLevel: "published" });
      const cid = ctx.course._id.toString();
      const pubMid = ctx.pubMod._id.toString();
      const unpubMid = ctx.unpubMod._id.toString();
      const pubLidInPub = ctx.pubLessonInPubMod._id.toString();
      const unpubLidInPub = ctx.unpubLessonInPubMod._id.toString();
      const pubLidInUnpub = ctx.pubLessonInUnpubMod._id.toString();

      const nonEditors = [
        { name: "signed-out", token: undefined },
        { name: "unrelated", token: ctx.unrelated.token },
        { name: "enrolled", token: ctx.enrolled.token },
        { name: "shared-with", token: ctx.shared.token },
      ];

      for (const actor of nonEditors) {
        const opts = actor.token ? { token: actor.token } : {};

        // 1) GET /api/courses (catalog for unrelated/signed-out; regular list for all)
        const listPath = actor.name === "unrelated" ? "/api/courses?catalog=true" : "/api/courses";
        const listRes = await listCourses(buildRequest("GET", listPath, opts));
        const { data: listData } = await parseResponse<{
          courses: Array<{
            _id: string;
            modules: Array<{ _id: string; lessons: Array<{ _id: string }> }>;
          }>;
        }>(listRes);
        const listedCourse = listData.courses.find((c) => c._id === cid);
        expect(listedCourse).toBeDefined();
        expect(listedCourse!.modules.map((m) => m._id)).toEqual([pubMid]);
        expect(listedCourse!.modules[0].lessons.map((l) => l._id)).toEqual([pubLidInPub]);

        // 2) GET /api/courses/[id]
        const detailRes = await getCourse(buildRequest("GET", `/api/courses/${cid}`, opts), {
          params: Promise.resolve({ id: cid }),
        });
        const { data: detailData } = await parseResponse<{
          course: { modules: Array<{ _id: string; lessons: string[] }> };
        }>(detailRes);
        expect(detailData.course.modules.map((m) => m._id)).toEqual([pubMid]);
        expect(detailData.course.modules[0].lessons).toEqual([pubLidInPub]);

        // 3) GET /api/courses/[id]/modules
        const modsRes = await listModules(buildRequest("GET", `/api/courses/${cid}/modules`, opts), {
          params: Promise.resolve({ id: cid }),
        });
        const { data: modsData } = await parseResponse<{
          modules: Array<{ _id: string; lessons: Array<{ _id: string }> }>;
        }>(modsRes);
        expect(modsData.modules.map((m) => m._id)).toEqual([pubMid]);
        expect(modsData.modules[0].lessons.map((l) => l._id)).toEqual([pubLidInPub]);

        // 4) GET /api/courses/[id]/modules/[moduleId]
        const pubModRes = await getModule(
          buildRequest("GET", `/api/courses/${cid}/modules/${pubMid}`, opts),
          { params: Promise.resolve({ id: cid, moduleId: pubMid }) }
        );
        const { data: pubModData } = await parseResponse<{
          module: { _id: string; lessons: Array<{ _id: string }> };
        }>(pubModRes);
        expect(pubModData.module.lessons.map((l) => l._id)).toEqual([pubLidInPub]);

        const unpubModRes = await getModule(
          buildRequest("GET", `/api/courses/${cid}/modules/${unpubMid}`, opts),
          { params: Promise.resolve({ id: cid, moduleId: unpubMid }) }
        );
        expect(unpubModRes.status).toBe(404);

        // 5) GET /api/courses/[id]/modules/[moduleId]/lessons
        const pubModLessonsRes = await listLessons(
          buildRequest("GET", `/api/courses/${cid}/modules/${pubMid}/lessons`, opts),
          { params: Promise.resolve({ id: cid, moduleId: pubMid }) }
        );
        const { data: pubModLessonsData } = await parseResponse<{
          lessons: Array<{ _id: string }>;
        }>(pubModLessonsRes);
        expect(pubModLessonsData.lessons.map((l) => l._id)).toEqual([pubLidInPub]);

        // Published lesson inside unpublished module must NOT be listed
        const unpubModLessonsRes = await listLessons(
          buildRequest("GET", `/api/courses/${cid}/modules/${unpubMid}/lessons`, opts),
          { params: Promise.resolve({ id: cid, moduleId: unpubMid }) }
        );
        expect(unpubModLessonsRes.status).toBe(404);

        // 6) GET /api/courses/[id]/modules/[moduleId]/lessons/[lessonId]
        const unpubLessonRes = await getLesson(
          buildRequest("GET", `/api/courses/${cid}/modules/${pubMid}/lessons/${unpubLidInPub}`, opts),
          { params: Promise.resolve({ id: cid, moduleId: pubMid, lessonId: unpubLidInPub }) }
        );
        expect(unpubLessonRes.status).toBe(404);

        // Published lesson inside unpublished module must NOT be readable
        const pubInUnpubRes = await getLesson(
          buildRequest("GET", `/api/courses/${cid}/modules/${unpubMid}/lessons/${pubLidInUnpub}`, opts),
          { params: Promise.resolve({ id: cid, moduleId: unpubMid, lessonId: pubLidInUnpub }) }
        );
        expect(pubInUnpubRes.status).toBe(404);
      }

      // Editors (instructor, owner, admin) see all modules and lessons
      for (const editor of [ctx.instructor, ctx.owner, ctx.admin]) {
        const opts = { token: editor.token };

        const listRes = await listCourses(buildRequest("GET", "/api/courses", opts));
        const { data: listData } = await parseResponse<{
          courses: Array<{
            _id: string;
            modules: Array<{ _id: string; lessons: Array<{ _id: string }> }>;
          }>;
        }>(listRes);
        const listedCourse = listData.courses.find((c) => c._id === cid);
        expect(listedCourse!.modules.map((m) => m._id)).toEqual([pubMid, unpubMid]);
        expect(listedCourse!.modules[0].lessons.map((l) => l._id)).toEqual([
          pubLidInPub,
          unpubLidInPub,
        ]);

        const detailRes = await getCourse(buildRequest("GET", `/api/courses/${cid}`, opts), {
          params: Promise.resolve({ id: cid }),
        });
        const { data: detailData } = await parseResponse<{
          course: { modules: Array<{ _id: string; lessons: string[] }> };
        }>(detailRes);
        expect(detailData.course.modules.map((m) => m._id)).toEqual([pubMid, unpubMid]);
        expect(detailData.course.modules[0].lessons).toEqual([pubLidInPub, unpubLidInPub]);

        const pubInUnpubRes = await getLesson(
          buildRequest("GET", `/api/courses/${cid}/modules/${unpubMid}/lessons/${pubLidInUnpub}`, opts),
          { params: Promise.resolve({ id: cid, moduleId: unpubMid, lessonId: pubLidInUnpub }) }
        );
        expect(pubInUnpubRes.status).toBe(200);
      }
    });
  });

  describe("Requirement 3: Strip editor-only lesson fields for non-editors while preserving UI-needed fields", () => {
    it("omits aiContext and internal/previous-version fields for non-editors and preserves generationStatus for shared-with", async () => {
      const ctx = await setupAudiencesAndCourse({ accessLevel: "published" });
      const cid = ctx.course._id.toString();
      const pubMid = ctx.pubMod._id.toString();
      const pubLid = ctx.pubLessonInPubMod._id.toString();

      const assertSanitized = (lesson: Record<string, unknown>) => {
        for (const field of EDITOR_ONLY_LESSON_FIELDS) {
          expect(lesson[field]).toBeUndefined();
          expect(Object.prototype.hasOwnProperty.call(lesson, field)).toBe(false);
        }
        expect(lesson.content).toBe("Visible lesson content");
        expect(lesson.generationStatus).toBe("completed");
        expect(lesson.keyTakeaways).toEqual(["Public takeaway"]);
        expect(Array.isArray(lesson.sources)).toBe(true);
        expect(Array.isArray(lesson.learningResources)).toBe(true);
      };

      for (const token of [undefined, ctx.unrelated.token, ctx.enrolled.token, ctx.shared.token]) {
        const opts = token ? { token } : {};

        // Module list
        const modsData = (
          await parseResponse<{ modules: Array<{ lessons: Record<string, unknown>[] }> }>(
            await listModules(buildRequest("GET", `/api/courses/${cid}/modules`, opts), {
              params: Promise.resolve({ id: cid }),
            })
          )
        ).data;
        assertSanitized(modsData.modules[0].lessons[0]);

        // Module detail
        const modData = (
          await parseResponse<{ module: { lessons: Record<string, unknown>[] } }>(
            await getModule(buildRequest("GET", `/api/courses/${cid}/modules/${pubMid}`, opts), {
              params: Promise.resolve({ id: cid, moduleId: pubMid }),
            })
          )
        ).data;
        assertSanitized(modData.module.lessons[0]);

        // Lesson list
        const lessonsData = (
          await parseResponse<{ lessons: Record<string, unknown>[] }>(
            await listLessons(
              buildRequest("GET", `/api/courses/${cid}/modules/${pubMid}/lessons`, opts),
              { params: Promise.resolve({ id: cid, moduleId: pubMid }) }
            )
          )
        ).data;
        assertSanitized(lessonsData.lessons[0]);

        // Lesson detail
        const lessonDetail = (
          await parseResponse<{
            lesson: Record<string, unknown>;
            permissions: { canEdit: boolean; isSharedWith: boolean };
          }>(
            await getLesson(
              buildRequest("GET", `/api/courses/${cid}/modules/${pubMid}/lessons/${pubLid}`, opts),
              { params: Promise.resolve({ id: cid, moduleId: pubMid, lessonId: pubLid }) }
            )
          )
        ).data;
        assertSanitized(lessonDetail.lesson);
        expect(lessonDetail.permissions.canEdit).toBe(false);
        expect(lessonDetail.permissions.isSharedWith).toBe(token === ctx.shared.token);
      }

      // Editors still receive aiContext and internal generation fields
      for (const editor of [ctx.instructor, ctx.owner, ctx.admin]) {
        const { data } = await parseResponse<{ lesson: Record<string, unknown> }>(
          await getLesson(
            buildRequest("GET", `/api/courses/${cid}/modules/${pubMid}/lessons/${pubLid}`, {
              token: editor.token,
            }),
            { params: Promise.resolve({ id: cid, moduleId: pubMid, lessonId: pubLid }) }
          )
        );
        expect(data.lesson.aiContext).toBe("SECRET_AI_CONTEXT_PROMPT");
        expect(data.lesson.previousContent).toBe("SECRET_PREVIOUS_CONTENT");
        expect(data.lesson.lessonOutline).toBe("SECRET_LESSON_OUTLINE");
        expect(data.lesson.generationConfig).toEqual({ provider: "openai", model: "gpt-4o" });
      }
    });
  });

  describe("Requirement 4: Cross-course and cross-module hierarchy verification", () => {
    it("returns 404 and leaves target records untouched for cross-course lesson and module operations", async () => {
      const instructorA = await createTestUser({ role: "user" });
      const instructorB = await createTestUser({ role: "user" });

      const { course: courseA } = await createTestCourse(instructorA.user._id, {
        title: "Course A",
        accessLevel: "published",
      });
      const { course: courseB } = await createTestCourse(instructorB.user._id, {
        title: "Course B",
        accessLevel: "published",
      });

      const { module: modA } = await createTestModule(courseA._id, {
        title: "Module A",
        isPublished: true,
      });
      const { module: modB } = await createTestModule(courseB._id, {
        title: "Module B",
        isPublished: true,
      });
      const lessonB = await createFullLesson(modB._id.toString(), {
        title: "Original Lesson B",
        isPublished: true,
      });

      const cidA = courseA._id.toString();
      const midA = modA._id.toString();
      const midB = modB._id.toString();
      const lidB = lessonB._id.toString();

      // Cross-course lesson GET (Course A URL + Module B + Lesson B)
      expect(
        (await getLesson(
          buildRequest("GET", `/api/courses/${cidA}/modules/${midB}/lessons/${lidB}`, {
            token: instructorA.token,
          }),
          { params: Promise.resolve({ id: cidA, moduleId: midB, lessonId: lidB }) }
        )).status
      ).toBe(404);

      // Cross-module lesson GET (Course A URL + Module A + Lesson B)
      expect(
        (await getLesson(
          buildRequest("GET", `/api/courses/${cidA}/modules/${midA}/lessons/${lidB}`, {
            token: instructorA.token,
          }),
          { params: Promise.resolve({ id: cidA, moduleId: midA, lessonId: lidB }) }
        )).status
      ).toBe(404);

      // Cross-course lesson PATCH must return 404 AND leave Lesson B unchanged
      const patchRes = await patchLesson(
        buildRequest("PATCH", `/api/courses/${cidA}/modules/${midB}/lessons/${lidB}`, {
          token: instructorA.token,
          body: { title: "Hijacked Title", content: "Hijacked Content" },
        }),
        { params: Promise.resolve({ id: cidA, moduleId: midB, lessonId: lidB }) }
      );
      expect(patchRes.status).toBe(404);

      const lessonBAfterPatch = await Lesson.findById(lidB);
      expect(lessonBAfterPatch?.title).toBe("Original Lesson B");
      expect(lessonBAfterPatch?.content).toBe("Visible lesson content");

      // Cross-course lesson CREATE must return 404 AND leave Module B unchanged
      const createRes = await createLesson(
        buildRequest("POST", `/api/courses/${cidA}/modules/${midB}/lessons`, {
          token: instructorA.token,
          body: { title: "Injected Lesson" },
        }),
        { params: Promise.resolve({ id: cidA, moduleId: midB }) }
      );
      expect(createRes.status).toBe(404);
      expect(await Lesson.countDocuments({ module: midB })).toBe(1);

      // Cross-course lesson DELETE must return 404 AND keep Lesson B
      const delLessonRes = await deleteLesson(
        buildRequest("DELETE", `/api/courses/${cidA}/modules/${midB}/lessons/${lidB}`, {
          token: instructorA.token,
        }),
        { params: Promise.resolve({ id: cidA, moduleId: midB, lessonId: lidB }) }
      );
      expect(delLessonRes.status).toBe(404);
      expect(await Lesson.findById(lidB)).not.toBeNull();

      // Cross-course module PATCH must return 404 AND leave Module B unchanged
      const patchModRes = await patchModule(
        buildRequest("PATCH", `/api/courses/${cidA}/modules/${midB}`, {
          token: instructorA.token,
          body: { title: "Hijacked Module" },
        }),
        { params: Promise.resolve({ id: cidA, moduleId: midB }) }
      );
      expect(patchModRes.status).toBe(404);
      expect((await Module.findById(midB))?.title).toBe("Module B");

      // Cross-course module DELETE must return 404 AND keep Module B and Lesson B
      const delModRes = await deleteModule(
        buildRequest("DELETE", `/api/courses/${cidA}/modules/${midB}`, {
          token: instructorA.token,
        }),
        { params: Promise.resolve({ id: cidA, moduleId: midB }) }
      );
      expect(delModRes.status).toBe(404);
      expect(await Module.findById(midB)).not.toBeNull();
      expect(await Lesson.findById(lidB)).not.toBeNull();
    });
  });

  describe("Requirement 5: Hide instructor email, enrolledStudents, and sharedWith from non-editors", () => {
    it("redacts sensitive fields for non-editors while preserving counts and caller enrollment status", async () => {
      const ctx = await setupAudiencesAndCourse({ accessLevel: "published" });
      const cid = ctx.course._id.toString();

      const nonEditors = [
        { name: "signed-out", token: undefined, expectedEnrolled: false, listUrl: "/api/courses" },
        {
          name: "unrelated",
          token: ctx.unrelated.token,
          expectedEnrolled: false,
          listUrl: "/api/courses?catalog=true",
        },
        { name: "enrolled", token: ctx.enrolled.token, expectedEnrolled: true, listUrl: "/api/courses" },
        { name: "shared-with", token: ctx.shared.token, expectedEnrolled: false, listUrl: "/api/courses" },
      ];

      for (const actor of nonEditors) {
        const opts = actor.token ? { token: actor.token } : {};

        // Course list
        const { data: listData } = await parseResponse<{
          courses: Array<Record<string, unknown> & { instructor: Record<string, unknown> }>;
        }>(await listCourses(buildRequest("GET", actor.listUrl, opts)));
        const listed = listData.courses.find((c) => c._id === cid)!;
        expect(listed).toBeDefined();
        expect(listed.instructor.name).toBe("Instructor Name");
        expect(listed.instructor.email).toBeUndefined();
        expect(listed.enrolledStudents).toBeUndefined();
        expect(listed.sharedWith).toBeUndefined();
        expect(listed.syllabusPrompt).toBeUndefined();
        expect(listed.learnerProfile).toBeUndefined();
        expect(listed.enrolledCount).toBe(1);
        expect(listed.isEnrolled).toBe(actor.expectedEnrolled);

        // Course detail
        const { data: detailData } = await parseResponse<{
          course: Record<string, unknown> & { instructor: Record<string, unknown> };
          permissions: { isEnrolled: boolean; canEdit: boolean };
        }>(
          await getCourse(buildRequest("GET", `/api/courses/${cid}`, opts), {
            params: Promise.resolve({ id: cid }),
          })
        );
        expect(detailData.course.instructor.name).toBe("Instructor Name");
        expect(detailData.course.instructor.email).toBeUndefined();
        expect(detailData.course.enrolledStudents).toBeUndefined();
        expect(detailData.course.sharedWith).toBeUndefined();
        expect(detailData.course.syllabusPrompt).toBeUndefined();
        expect(detailData.course.learnerProfile).toBeUndefined();
        expect(detailData.course.enrolledCount).toBe(1);
        expect(detailData.permissions.isEnrolled).toBe(actor.expectedEnrolled);
        expect(detailData.permissions.canEdit).toBe(false);
      }

      // Editors receive instructor email and sharedWith
      for (const editor of [ctx.instructor, ctx.owner, ctx.admin]) {
        const { data: detailData } = await parseResponse<{
          course: Record<string, unknown> & { instructor: Record<string, unknown> };
          permissions: { canEdit: boolean };
        }>(
          await getCourse(buildRequest("GET", `/api/courses/${cid}`, { token: editor.token }), {
            params: Promise.resolve({ id: cid }),
          })
        );
        expect(detailData.course.instructor.email).toBe(ctx.instructorEmail);
        expect(Array.isArray(detailData.course.sharedWith)).toBe(true);
        expect(detailData.course.syllabusPrompt).toBe("PRIVATE_SYLLABUS_PROMPT");
        expect(detailData.course.learnerProfile).toBeDefined();
        expect(detailData.permissions.canEdit).toBe(true);
      }
    });
  });

  describe("Requirement 6: Moderation-removed enroll, report existence hiding, metadata/OG privacy, and cache isolation", () => {
    it("refuses enrollment in moderation-removed courses for both outsiders and shared-with users", async () => {
      const ctx = await setupAudiencesAndCourse({
        accessLevel: "published",
        moderationRemovedAt: new Date(),
      });
      const cid = ctx.course._id.toString();

      // Unrelated user cannot see it -> 404
      const unrelatedRes = await enrollCourse(
        buildRequest("POST", `/api/courses/${cid}/enroll`, { token: ctx.unrelated.token }),
        { params: Promise.resolve({ id: cid }) }
      );
      expect(unrelatedRes.status).toBe(404);
      expect(await Enrollment.isEnrolled(ctx.course._id, ctx.unrelated.user._id)).toBe(false);

      // Shared-with user can view it, but cannot enroll -> 400
      const sharedRes = await enrollCourse(
        buildRequest("POST", `/api/courses/${cid}/enroll`, { token: ctx.shared.token }),
        { params: Promise.resolve({ id: cid }) }
      );
      expect(sharedRes.status).toBe(400);
      expect(await Enrollment.isEnrolled(ctx.course._id, ctx.shared.user._id)).toBe(false);

      // Course detail also reports canEnroll: false for shared-with user
      const { data: detailData } = await parseResponse<{
        permissions: { canEnroll: boolean };
      }>(
        await getCourse(buildRequest("GET", `/api/courses/${cid}`, { token: ctx.shared.token }), {
          params: Promise.resolve({ id: cid }),
        })
      );
      expect(detailData.permissions.canEnroll).toBe(false);
    });

    it("reporting returns 404 without creating a report when caller cannot view the course", async () => {
      const restrictedCtx = await setupAudiencesAndCourse({
        title: "Secret Restricted Course",
        accessLevel: "restricted",
      });
      const removedCtx = await setupAudiencesAndCourse({
        title: "Moderated Course",
        accessLevel: "published",
        moderationRemovedAt: new Date(),
      });

      const fakeId = "507f1f77bcf86cd799439099";

      const nonExistentRes = await reportCourse(
        buildRequest("POST", `/api/courses/${fakeId}/report`, {
          token: restrictedCtx.unrelated.token,
          body: { reason: "spam" },
        }),
        { params: Promise.resolve({ id: fakeId }) }
      );
      const restrictedRes = await reportCourse(
        buildRequest("POST", `/api/courses/${restrictedCtx.course._id}/report`, {
          token: restrictedCtx.unrelated.token,
          body: { reason: "spam" },
        }),
        { params: Promise.resolve({ id: restrictedCtx.course._id.toString() }) }
      );
      const removedRes = await reportCourse(
        buildRequest("POST", `/api/courses/${removedCtx.course._id}/report`, {
          token: removedCtx.unrelated.token,
          body: { reason: "spam" },
        }),
        { params: Promise.resolve({ id: removedCtx.course._id.toString() }) }
      );

      expect(nonExistentRes.status).toBe(404);
      expect(restrictedRes.status).toBe(404);
      expect(removedRes.status).toBe(404);
      expect(await Report.countDocuments({})).toBe(0);

      // A user who CAN view (shared-with) can still report
      const allowedRes = await reportCourse(
        buildRequest("POST", `/api/courses/${restrictedCtx.course._id}/report`, {
          token: restrictedCtx.shared.token,
          body: { reason: "inappropriate", details: "Problematic material" },
        }),
        { params: Promise.resolve({ id: restrictedCtx.course._id.toString() }) }
      );
      expect(allowedRes.status).toBe(201);
      expect(await Report.countDocuments({ course: restrictedCtx.course._id })).toBe(1);
    });

    it("does not leak titles of restricted or moderation-removed courses in metadata or OG image", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { course: pub } = await createTestCourse(teacher._id, {
        title: "Public Course Title",
        accessLevel: "published",
      });
      const { course: unlisted } = await createTestCourse(teacher._id, {
        title: "Unlisted Course Title",
        accessLevel: "unlisted",
      });
      const { course: restricted } = await createTestCourse(teacher._id, {
        title: "TOP_SECRET_RESTRICTED_TITLE",
        accessLevel: "restricted",
      });
      const { course: removed } = await createTestCourse(teacher._id, {
        title: "TOP_SECRET_MODERATION_TITLE",
        accessLevel: "published",
        moderationRemovedAt: new Date(),
      });

      // Metadata checks
      const pubMeta = await generateMetadata({ params: Promise.resolve({ id: pub._id.toString() }) });
      expect(pubMeta.title).toBe("Public Course Title | Kantigo");

      const unlistedMeta = await generateMetadata({
        params: Promise.resolve({ id: unlisted._id.toString() }),
      });
      expect(unlistedMeta.title).toBe("Unlisted Course Title | Kantigo");

      const restrictedMeta = await generateMetadata({
        params: Promise.resolve({ id: restricted._id.toString() }),
      });
      expect(restrictedMeta.title).toBe("Course Not Found");
      expect(JSON.stringify(restrictedMeta)).not.toContain("TOP_SECRET_RESTRICTED_TITLE");

      const removedMeta = await generateMetadata({
        params: Promise.resolve({ id: removed._id.toString() }),
      });
      expect(removedMeta.title).toBe("Course Not Found");
      expect(JSON.stringify(removedMeta)).not.toContain("TOP_SECRET_MODERATION_TITLE");

      // OG Image checks
      const pubOg = (await OGImage({
        params: Promise.resolve({ id: pub._id.toString() }),
      })) as unknown as { element: unknown };
      expect(JSON.stringify(pubOg.element)).toContain("Public Course Title");

      const unlistedOg = (await OGImage({
        params: Promise.resolve({ id: unlisted._id.toString() }),
      })) as unknown as { element: unknown };
      expect(JSON.stringify(unlistedOg.element)).toContain("Unlisted Course Title");

      const restrictedOg = (await OGImage({
        params: Promise.resolve({ id: restricted._id.toString() }),
      })) as unknown as { element: unknown };
      expect(JSON.stringify(restrictedOg.element)).not.toContain("TOP_SECRET_RESTRICTED_TITLE");
      expect(JSON.stringify(restrictedOg.element)).toContain("Kantigo");

      const removedOg = (await OGImage({
        params: Promise.resolve({ id: removed._id.toString() }),
      })) as unknown as { element: unknown };
      expect(JSON.stringify(removedOg.element)).not.toContain("TOP_SECRET_MODERATION_TITLE");
      expect(JSON.stringify(removedOg.element)).toContain("Kantigo");
    });

    it("keeps public course list cache isolated from editor responses and invalidates on module unpublish", async () => {
      const ctx = await setupAudiencesAndCourse({ accessLevel: "published" });
      const cid = ctx.course._id.toString();
      const pubMid = ctx.pubMod._id.toString();

      // Warm public cache as signed-out user
      const firstPublic = await parseResponse<{
        courses: Array<{
          _id: string;
          instructor: { email?: string };
          modules: Array<{ _id: string }>;
        }>;
      }>(await listCourses(buildRequest("GET", "/api/courses")));
      expect(firstPublic.data.courses[0].instructor.email).toBeUndefined();
      expect(firstPublic.data.courses[0].modules.map((m) => m._id)).toEqual([pubMid]);

      // Editor must NOT receive the signed-out cached payload
      const editorResp = await parseResponse<{
        courses: Array<{
          _id: string;
          instructor: { email?: string };
          modules: Array<{ _id: string }>;
        }>;
      }>(await listCourses(buildRequest("GET", "/api/courses", { token: ctx.instructor.token })));
      const editorCourse = editorResp.data.courses.find((c) => c._id === cid)!;
      expect(editorCourse.instructor.email).toBe(ctx.instructorEmail);
      expect(editorCourse.modules).toHaveLength(2);

      // Unpublishing the published module invalidates public/catalog caches
      const unpublishRes = await patchModule(
        buildRequest("PATCH", `/api/courses/${cid}/modules/${pubMid}`, {
          token: ctx.instructor.token,
          body: { isPublished: false },
        }),
        { params: Promise.resolve({ id: cid, moduleId: pubMid }) }
      );
      expect(unpublishRes.status).toBe(200);

      const secondPublic = await parseResponse<{
        courses: Array<{ _id: string; modules: Array<{ _id: string }> }>;
      }>(await listCourses(buildRequest("GET", "/api/courses")));
      expect(secondPublic.data.courses[0].modules).toEqual([]);
    });
  });
});
