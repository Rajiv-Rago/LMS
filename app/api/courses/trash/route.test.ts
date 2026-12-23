import { NextRequest } from "next/server";
import {
  connectTestDb,
  clearTestDb,
  disconnectTestDb,
} from "@/__tests__/helpers/db";
import {
  createTestCourse,
  createTestEnrollment,
  createTestModule,
  createTestUser,
} from "@/__tests__/helpers/fixtures";
import { buildRequest, parseResponse } from "@/__tests__/helpers/api";
import { Course, Lesson, Module } from "@/lib/models";
import { GET as trashGET, PATCH as trashPATCH } from "./route";
import { DELETE as courseDELETE } from "@/app/api/courses/[id]/route";
import { DELETE as syllabusDELETE } from "@/app/api/courses/ai/[courseId]/syllabus/route";
import { POST as generatePOST } from "@/app/api/courses/generate/route";
import { GET as myCoursesGET } from "@/app/api/courses/ai/my-courses/route";
import { PURGING_SENTINEL } from "@/lib/courseTrash";

jest.mock("@/lib/queue", () => ({
  enqueueJob: jest.fn().mockResolvedValue("mock-job-id"),
}));

jest.mock("@/lib/ai/rateLimit", () => ({
  enforceAIRateLimit: jest.fn().mockResolvedValue({
    blocked: false,
    result: {
      allowed: true,
      limit: 10,
      used: 1,
      remaining: 9,
      cost: 1,
      resetAt: new Date().toISOString(),
    },
  }),
  addRateLimitHeaders: jest.fn(),
}));

jest.mock("@/lib/ai/utils/providerResolver", () => ({
  resolveProvider: jest.fn().mockReturnValue({
    provider: "openai",
    apiKey: "test-key",
    model: "gpt-4o-mini",
  }),
}));

const originalEnv = { ...process.env };

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
  process.env = { ...originalEnv };
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

describe("Course soft delete & user trash routes", () => {
  describe("DELETE /api/courses/ai/[courseId]/syllabus", () => {
    it("soft-deletes an AI course with deletedAt while preserving modules and lessons for restore", async () => {
      const { user: owner, token: ownerToken } = await createTestUser();
      const { course } = await createTestCourse(owner._id, {
        title: "AI Python Course",
        owner: owner._id,
      });
      const { module: mod } = await createTestModule(course._id, { title: "Mod 1" });
      const lesson = await Lesson.create({
        title: "Lesson 1",
        module: mod._id,
        contentType: "text",
        content: "Keep me",
        order: 0,
      });

      delete process.env.COURSE_TRASH_AUTO_PURGE;
      const res = await syllabusDELETE(
        buildRequest("DELETE", `/api/courses/ai/${course._id}/syllabus`, {
          token: ownerToken,
        }),
        { params: Promise.resolve({ courseId: course._id.toString() }) }
      );
      const { status, data } = await parseResponse<{
        message: string;
        deletedAt: string;
        autoPurgeEnabled: boolean;
        purgeAt?: string;
      }>(res);

      expect(status).toBe(200);
      expect(data.deletedAt).toBeTruthy();
      expect(data.autoPurgeEnabled).toBe(false);
      expect(data.purgeAt).toBeUndefined();

      // Hidden from normal queries, but still exists in DB with deletedAt + modules + lessons intact
      expect(await Course.findById(course._id)).toBeNull();
      const trashed = await Course.findOne({ _id: course._id }, null, {
        includeSoftDeleted: true,
      });
      expect(trashed).not.toBeNull();
      expect(trashed!.deletedAt).toBeInstanceOf(Date);
      expect(await Module.findById(mod._id)).not.toBeNull();
      expect(await Lesson.findById(lesson._id)).not.toBeNull();

      // Restorable via PATCH /api/courses/trash
      const restoreRes = await trashPATCH(
        buildRequest("PATCH", `/api/courses/trash`, {
          token: ownerToken,
          searchParams: { id: course._id.toString() },
        })
      );
      expect(restoreRes.status).toBe(200);
      expect(await Course.findById(course._id)).not.toBeNull();
      expect(await Lesson.findById(lesson._id)).not.toBeNull();
    });

    it("enforces auth, CSRF, ObjectId validation, and owner-only access", async () => {
      const { user: owner } = await createTestUser();
      const { user: other, token: otherToken } = await createTestUser();
      const { course } = await createTestCourse(owner._id, { owner: owner._id });
      await Course.findByIdAndUpdate(course._id, { $push: { sharedWith: other._id } });

      // Missing CSRF header -> 403
      const noCsrf = await syllabusDELETE(
        new NextRequest(`http://localhost:3000/api/courses/ai/${course._id}/syllabus`, {
          method: "DELETE",
        }),
        { params: Promise.resolve({ courseId: course._id.toString() }) }
      );
      expect(noCsrf.status).toBe(403);

      // Unauthenticated -> 401
      const unauth = await syllabusDELETE(
        buildRequest("DELETE", `/api/courses/ai/${course._id}/syllabus`),
        { params: Promise.resolve({ courseId: course._id.toString() }) }
      );
      expect(unauth.status).toBe(401);

      // Invalid ObjectId -> 400
      const badId = await syllabusDELETE(
        buildRequest("DELETE", `/api/courses/ai/not-valid/syllabus`, {
          token: otherToken,
        }),
        { params: Promise.resolve({ courseId: "not-valid" }) }
      );
      expect(badId.status).toBe(400);

      // Non-owner -> 404 and course untouched
      const notOwner = await syllabusDELETE(
        buildRequest("DELETE", `/api/courses/ai/${course._id}/syllabus`, {
          token: otherToken,
        }),
        { params: Promise.resolve({ courseId: course._id.toString() }) }
      );
      expect(notOwner.status).toBe(404);
      expect(await Course.findById(course._id)).not.toBeNull();
    });
  });

  describe("DELETE /api/courses/[id] purgeAt metadata", () => {
    it("omits purgeAt when automatic purging is disabled and includes it when enabled", async () => {
      const { user, token } = await createTestUser();
      const { course: c1 } = await createTestCourse(user._id, { title: "C1" });
      const { course: c2 } = await createTestCourse(user._id, { title: "C2" });

      delete process.env.COURSE_TRASH_AUTO_PURGE;
      const resOff = await courseDELETE(
        buildRequest("DELETE", `/api/courses/${c1._id}`, { token }),
        { params: Promise.resolve({ id: c1._id.toString() }) }
      );
      const bodyOff = await parseResponse<{
        message: string;
        autoPurgeEnabled: boolean;
        purgeAt?: string;
      }>(resOff);
      expect(bodyOff.status).toBe(200);
      expect(bodyOff.data.message).toBe("Course deleted successfully");
      expect(bodyOff.data.autoPurgeEnabled).toBe(false);
      expect(bodyOff.data.purgeAt).toBeUndefined();

      process.env.COURSE_TRASH_AUTO_PURGE = "true";
      process.env.COURSE_TRASH_DAYS = "14";
      const resOn = await courseDELETE(
        buildRequest("DELETE", `/api/courses/${c2._id}`, { token }),
        { params: Promise.resolve({ id: c2._id.toString() }) }
      );
      const bodyOn = await parseResponse<{
        autoPurgeEnabled: boolean;
        purgeAt?: string;
      }>(resOn);
      expect(bodyOn.status).toBe(200);
      expect(bodyOn.data.autoPurgeEnabled).toBe(true);
      expect(bodyOn.data.purgeAt).toBeTruthy();
      expect(new Date(bodyOn.data.purgeAt!).getTime()).toBeGreaterThan(Date.now());
    });
  });

  describe("GET /api/courses/trash", () => {
    it("requires authentication", async () => {
      const res = await trashGET(buildRequest("GET", "/api/courses/trash"));
      expect(res.status).toBe(401);
    });

    it("lists only editable deleted courses for users and all deleted courses for admins", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser();
      const { user: ownerOnly, token: ownerOnlyToken } = await createTestUser();
      const { user: student, token: studentToken } = await createTestUser();
      const { token: adminToken } = await createTestUser({ role: "admin" });

      const { course: instructorCourse } = await createTestCourse(teacher._id, {
        title: "Instructor Course",
      });
      const { course: ownedCourse } = await createTestCourse(teacher._id, {
        title: "Owner Course",
        owner: ownerOnly._id,
      });
      const { course: activeCourse } = await createTestCourse(teacher._id, {
        title: "Active Course",
      });
      await createTestEnrollment(instructorCourse._id, student._id);
      await Course.findByIdAndUpdate(instructorCourse._id, {
        $push: { sharedWith: student._id },
      });

      const oldDate = new Date("2025-01-01T00:00:00Z");
      await Course.updateOne({ _id: instructorCourse._id }, { $set: { deletedAt: oldDate } });
      await Course.updateOne({ _id: ownedCourse._id }, { $set: { deletedAt: new Date() } });

      // Default: auto-purge OFF -> old course is still listed and purgeAt is omitted
      delete process.env.COURSE_TRASH_AUTO_PURGE;
      const teacherRes = await parseResponse<{
        courses: Array<{ _id: string; title: string; purgeAt?: string }>;
        autoPurgeEnabled: boolean;
        retentionDays: number;
      }>(await trashGET(buildRequest("GET", "/api/courses/trash", { token: teacherToken })));
      expect(teacherRes.status).toBe(200);
      expect(teacherRes.data.autoPurgeEnabled).toBe(false);
      expect(teacherRes.data.retentionDays).toBe(30);
      expect(teacherRes.data.courses.map((c) => c.title).sort()).toEqual([
        "Instructor Course",
        "Owner Course",
      ]);
      expect(teacherRes.data.courses.every((c) => c.purgeAt === undefined)).toBe(true);

      // Owner-only sees only the course they own
      const ownerRes = await parseResponse<{ courses: Array<{ title: string }> }>(
        await trashGET(buildRequest("GET", "/api/courses/trash", { token: ownerOnlyToken }))
      );
      expect(ownerRes.data.courses.map((c) => c.title)).toEqual(["Owner Course"]);

      // Enrolled + sharedWith student cannot see trashed courses they cannot edit
      const studentRes = await parseResponse<{ courses: unknown[] }>(
        await trashGET(buildRequest("GET", "/api/courses/trash", { token: studentToken }))
      );
      expect(studentRes.data.courses).toEqual([]);

      // Admin sees all trashed courses (not activeCourse)
      const adminRes = await parseResponse<{ courses: Array<{ _id: string }> }>(
        await trashGET(buildRequest("GET", "/api/courses/trash", { token: adminToken }))
      );
      expect(adminRes.data.courses).toHaveLength(2);
      expect(adminRes.data.courses.map((c) => c._id)).not.toContain(activeCourse._id.toString());

      // Auto-purge ON -> expired course is hidden, fresh course includes purgeAt
      process.env.COURSE_TRASH_AUTO_PURGE = "true";
      process.env.COURSE_TRASH_DAYS = "30";
      const autoRes = await parseResponse<{
        courses: Array<{ title: string; purgeAt?: string }>;
        autoPurgeEnabled: boolean;
      }>(await trashGET(buildRequest("GET", "/api/courses/trash", { token: teacherToken })));
      expect(autoRes.data.autoPurgeEnabled).toBe(true);
      expect(autoRes.data.courses.map((c) => c.title)).toEqual(["Owner Course"]);
      expect(autoRes.data.courses[0].purgeAt).toBeTruthy();
    });
  });

  describe("PATCH /api/courses/trash", () => {
    it("enforces CSRF, auth, validation, permissions, retention and purging sentinel", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser();
      const { user: student, token: studentToken } = await createTestUser();
      const { token: adminToken } = await createTestUser({ role: "admin" });

      const { course } = await createTestCourse(teacher._id, { title: "Deleted Course" });
      await createTestEnrollment(course._id, student._id);
      await Course.updateOne({ _id: course._id }, { $set: { deletedAt: new Date("2025-01-01T00:00:00Z") } });

      // Missing CSRF -> 403
      const noCsrf = await trashPATCH(
        new NextRequest(`http://localhost:3000/api/courses/trash?id=${course._id}`, {
          method: "PATCH",
        })
      );
      expect(noCsrf.status).toBe(403);

      // Unauthenticated -> 401
      const unauth = await trashPATCH(
        buildRequest("PATCH", "/api/courses/trash", {
          searchParams: { id: course._id.toString() },
        })
      );
      expect(unauth.status).toBe(401);

      // Missing / invalid ID -> 400
      const missingId = await trashPATCH(
        buildRequest("PATCH", "/api/courses/trash", { token: teacherToken })
      );
      expect(missingId.status).toBe(400);

      const invalidId = await trashPATCH(
        buildRequest("PATCH", "/api/courses/trash", {
          token: teacherToken,
          searchParams: { id: "bad-id" },
        })
      );
      expect(invalidId.status).toBe(400);

      // Non-editor -> 403
      const forbidden = await trashPATCH(
        buildRequest("PATCH", "/api/courses/trash", {
          token: studentToken,
          searchParams: { id: course._id.toString() },
        })
      );
      expect(forbidden.status).toBe(403);

      // Auto-purge ON + expired -> 404
      process.env.COURSE_TRASH_AUTO_PURGE = "true";
      const expiredRes = await trashPATCH(
        buildRequest("PATCH", "/api/courses/trash", {
          token: teacherToken,
          searchParams: { id: course._id.toString() },
        })
      );
      expect(expiredRes.status).toBe(404);

      // Auto-purge OFF -> old course CAN be restored (also tests JSON body courseId)
      delete process.env.COURSE_TRASH_AUTO_PURGE;
      const restoreRes = await trashPATCH(
        buildRequest("PATCH", "/api/courses/trash", {
          token: teacherToken,
          body: { courseId: course._id.toString() },
        })
      );
      expect(restoreRes.status).toBe(200);
      // Only identifying fields are returned, never the roster or share list
      expect((await restoreRes.json()).course).toEqual({
        _id: course._id.toString(),
        title: course.title,
      });
      expect(await Course.findById(course._id)).not.toBeNull();

      // Course currently mid-purge (PURGING_SENTINEL) -> 404 even for admin
      await Course.updateOne({ _id: course._id }, { $set: { deletedAt: PURGING_SENTINEL } });
      const purgingRes = await trashPATCH(
        buildRequest("PATCH", "/api/courses/trash", {
          token: adminToken,
          searchParams: { id: course._id.toString() },
        })
      );
      expect(purgingRes.status).toBe(404);
    });

    it("excludes deleted AI courses from generation/my-courses counts and prevents delete-generate-restore from exceeding the limit", async () => {
      const { user, token } = await createTestUser({ role: "user" });
      const { token: adminToken } = await createTestUser({ role: "admin" });

      const ownedCourses = [];
      for (let i = 0; i < 5; i++) {
        const { course } = await createTestCourse(user._id, {
          owner: user._id,
          title: `AI Course ${i + 1}`,
        });
        ownedCourses.push(course);
      }

      // At 5 active courses, generation is blocked
      const blockedGen = await generatePOST(
        buildRequest("POST", "/api/courses/generate", {
          token,
          body: { topic: "New Topic", skillLevel: "beginner" },
        })
      );
      expect(blockedGen.status).toBe(429);

      // Soft-delete 1 course -> deleted course no longer counts in generate or my-courses total
      const delRes = await syllabusDELETE(
        buildRequest("DELETE", `/api/courses/ai/${ownedCourses[0]._id}/syllabus`, {
          token,
        }),
        { params: Promise.resolve({ courseId: ownedCourses[0]._id.toString() }) }
      );
      expect(delRes.status).toBe(200);

      const myCoursesRes = await parseResponse<{
        courses: unknown[];
        pagination: { total: number };
      }>(await myCoursesGET(buildRequest("GET", "/api/courses/ai/my-courses", { token })));
      expect(myCoursesRes.status).toBe(200);
      expect(myCoursesRes.data.courses).toHaveLength(4);
      expect(myCoursesRes.data.pagination.total).toBe(4);

      // Generation is now allowed again (only 4 active owned courses)
      const allowedGen = await generatePOST(
        buildRequest("POST", "/api/courses/generate", {
          token,
          body: { topic: "Replacement Topic", skillLevel: "beginner" },
        })
      );
      expect(allowedGen.status).toBe(202);

      // Suppose the 5th replacement course is created -> restoring the deleted 1st course is blocked for non-admin
      const { course: replacement } = await createTestCourse(user._id, {
        owner: user._id,
        title: "Replacement Course",
      });
      const blockedRestore = await parseResponse<{ error: string }>(
        await trashPATCH(
          buildRequest("PATCH", "/api/courses/trash", {
            token,
            searchParams: { id: ownedCourses[0]._id.toString() },
          })
        )
      );
      expect(blockedRestore.status).toBe(409);
      expect(blockedRestore.data.error).toMatch(/maximum of 5 courses/i);
      expect(await Course.findById(ownedCourses[0]._id)).toBeNull();

      // Restoring an instructor-only course (no `owner`) is NOT blocked by the owned-course limit
      const { course: instructorOnly } = await createTestCourse(user._id, {
        title: "Instructor Only Course",
      });
      await Course.updateOne(
        { _id: instructorOnly._id },
        { $set: { deletedAt: new Date() } }
      );
      const nonOwnedRestore = await trashPATCH(
        buildRequest("PATCH", "/api/courses/trash", {
          token,
          searchParams: { id: instructorOnly._id.toString() },
        })
      );
      expect(nonOwnedRestore.status).toBe(200);

      // Deleting one active owned course frees a slot so non-admin restore succeeds
      await Course.updateOne({ _id: replacement._id }, { $set: { deletedAt: new Date() } });
      const okRestore = await trashPATCH(
        buildRequest("PATCH", "/api/courses/trash", {
          token,
          searchParams: { id: ownedCourses[0]._id.toString() },
        })
      );
      expect(okRestore.status).toBe(200);

      // Admin restore bypasses the non-admin limit
      const adminRestore = await trashPATCH(
        buildRequest("PATCH", "/api/courses/trash", {
          token: adminToken,
          searchParams: { id: replacement._id.toString() },
        })
      );
      expect(adminRestore.status).toBe(200);
    });
  });
});
