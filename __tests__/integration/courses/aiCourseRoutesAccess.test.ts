import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestModule,
  createTestEnrollment,
} from "../../helpers/fixtures";
import { buildRequest } from "../../helpers/api";
import { Course, Enrollment, Lesson, Module } from "@/lib/models";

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

jest.mock("@/lib/ai", () => ({
  createAIProvider: jest.fn().mockReturnValue({}),
  resolveProvider: jest.fn().mockReturnValue({
    provider: "openai",
    apiKey: "test-key",
    model: "gpt-4o-mini",
  }),
}));

jest.mock("@/lib/ai/utils/userPreferences", () => ({
  getUserAIPreferences: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/ai/services/learningResources", () => ({
  selectLearningResources: jest.fn().mockResolvedValue([
    {
      title: "Verified Guide",
      url: "https://example.com/guide",
      description: "Free tutorial",
      type: "tutorial",
      requiresSignup: false,
    },
  ]),
}));

jest.mock("@/lib/logger", () => ({
  captureException: jest.fn(),
}));

import { GET as syllabusGET, PATCH as syllabusPATCH } from "@/app/api/courses/ai/[courseId]/syllabus/route";
import { POST as moduleGeneratePOST } from "@/app/api/courses/ai/[courseId]/modules/[moduleId]/generate/route";
import { POST as generateAllPOST } from "@/app/api/courses/ai/[courseId]/generate-all/route";
import { POST as resourcesPOST } from "@/app/api/courses/ai/[courseId]/lessons/[lessonId]/resources/route";
import { enqueueJob } from "@/lib/queue";
import { enforceAIRateLimit } from "@/lib/ai/rateLimit";
import { selectLearningResources } from "@/lib/ai/services/learningResources";

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
  await clearTestDb();
  jest.clearAllMocks();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

async function createOwnedCourse(ownerId: string, title: string) {
  const { course } = await createTestCourse(ownerId, { owner: ownerId, title });
  course.syllabusStatus = "completed";
  await course.save();

  const { module } = await createTestModule(course._id, {
    title: `${title} Module 1`,
    isPublished: true,
  });
  module.contentStatus = "skeleton";
  await module.save();

  const lesson = await Lesson.create({
    title: `${title} Lesson 1`,
    module: module._id,
    contentType: "text",
    content: "Original lesson content",
    lessonOutline: "Outline 1",
    order: 0,
    isPublished: true,
    generationStatus: "completed",
  });
  module.lessons = [lesson._id];
  await module.save();

  return { course, module, lesson };
}

describe("app/api/courses/ai/[courseId] cross-course ownership checks", () => {
  describe("PATCH & GET /api/courses/ai/[courseId]/syllabus", () => {
    it("rejects foreign moduleId and lessonId with 404 before mutating or deleting any course modules/lessons", async () => {
      const { user: owner, token: ownerToken } = await createTestUser();
      const first = await createOwnedCourse(owner._id.toString(), "Course A");
      const second = await createOwnedCourse(owner._id.toString(), "Course B");

      // Foreign moduleId from Course B passed into Course A PATCH
      const foreignModRes = await syllabusPATCH(
        buildRequest("PATCH", `/api/courses/ai/${first.course._id}/syllabus`, {
          token: ownerToken,
          body: {
            title: "Should Not Update",
            modules: [
              {
                _id: second.module._id.toString(),
                title: "Hijacked Module",
                order: 0,
                lessons: [],
              },
            ],
          },
        }),
        { params: Promise.resolve({ courseId: first.course._id.toString() }) }
      );
      expect(foreignModRes.status).toBe(404);

      // Verify neither Course A nor Course B was modified or had modules deleted
      expect((await Course.findById(first.course._id))?.title).toBe("Course A");
      expect(await Module.findById(first.module._id)).not.toBeNull();
      expect(await Lesson.findById(first.lesson._id)).not.toBeNull();
      expect((await Module.findById(second.module._id))?.title).toBe("Course B Module 1");

      // Foreign lessonId from Course B passed under Course A's valid module
      const foreignLessonRes = await syllabusPATCH(
        buildRequest("PATCH", `/api/courses/ai/${first.course._id}/syllabus`, {
          token: ownerToken,
          body: {
            modules: [
              {
                _id: first.module._id.toString(),
                title: "Course A Module 1",
                order: 0,
                lessons: [
                  {
                    _id: second.lesson._id.toString(),
                    title: "Hijacked Lesson",
                    lessonOutline: "Tampered",
                    order: 0,
                  },
                ],
              },
            ],
          },
        }),
        { params: Promise.resolve({ courseId: first.course._id.toString() }) }
      );
      expect(foreignLessonRes.status).toBe(404);
      expect((await Lesson.findById(first.lesson._id))?.title).toBe("Course A Lesson 1");
      expect((await Lesson.findById(second.lesson._id))?.title).toBe("Course B Lesson 1");

      // Invalid ObjectId returns 400 before mutation
      const invalidIdRes = await syllabusPATCH(
        buildRequest("PATCH", `/api/courses/ai/${first.course._id}/syllabus`, {
          token: ownerToken,
          body: {
            modules: [
              {
                _id: "not-an-object-id",
                title: "Bad Module",
                order: 0,
                lessons: [],
              },
            ],
          },
        }),
        { params: Promise.resolve({ courseId: first.course._id.toString() }) }
      );
      expect(invalidIdRes.status).toBe(400);
      expect(await Module.findById(first.module._id)).not.toBeNull();
    });

    it("rejects non-owner users (student, shared-with, lost-access) on syllabus GET and PATCH", async () => {
      const { user: owner } = await createTestUser();
      const { user: student, token: studentToken } = await createTestUser();
      const { user: sharedUser, token: sharedToken } = await createTestUser();
      const { user: lostUser, token: lostToken } = await createTestUser();

      const first = await createOwnedCourse(owner._id.toString(), "Course A");
      await Course.findByIdAndUpdate(first.course._id, {
        $push: { sharedWith: sharedUser._id },
      });
      await createTestEnrollment(first.course._id, student._id);
      const { enrollment } = await createTestEnrollment(first.course._id, lostUser._id);
      await Enrollment.deleteOne({ _id: enrollment._id });

      for (const token of [studentToken, sharedToken, lostToken]) {
        const getRes = await syllabusGET(
          buildRequest("GET", `/api/courses/ai/${first.course._id}/syllabus`, { token }),
          { params: Promise.resolve({ courseId: first.course._id.toString() }) }
        );
        expect(getRes.status).toBe(404);

        const patchRes = await syllabusPATCH(
          buildRequest("PATCH", `/api/courses/ai/${first.course._id}/syllabus`, {
            token,
            body: { title: "Unauthorized Edit" },
          }),
          { params: Promise.resolve({ courseId: first.course._id.toString() }) }
        );
        expect(patchRes.status).toBe(404);
      }
    });
  });

  describe("POST /api/courses/ai/[courseId]/modules/[moduleId]/generate", () => {
    it("rejects a moduleId from another course with 404 before credit charge or job enqueue", async () => {
      const { user: owner, token: ownerToken } = await createTestUser();
      const first = await createOwnedCourse(owner._id.toString(), "Course A");
      const second = await createOwnedCourse(owner._id.toString(), "Course B");

      const res = await moduleGeneratePOST(
        buildRequest(
          "POST",
          `/api/courses/ai/${first.course._id}/modules/${second.module._id}/generate`,
          { token: ownerToken, body: {} }
        ),
        {
          params: Promise.resolve({
            courseId: first.course._id.toString(),
            moduleId: second.module._id.toString(),
          }),
        }
      );
      expect(res.status).toBe(404);
      expect(enforceAIRateLimit).not.toHaveBeenCalled();
      expect(enqueueJob).not.toHaveBeenCalled();
    });

    it("enqueues generation for a module belonging to the URL course", async () => {
      const { user: owner, token: ownerToken } = await createTestUser();
      const first = await createOwnedCourse(owner._id.toString(), "Course A");

      const res = await moduleGeneratePOST(
        buildRequest(
          "POST",
          `/api/courses/ai/${first.course._id}/modules/${first.module._id}/generate`,
          { token: ownerToken, body: {} }
        ),
        {
          params: Promise.resolve({
            courseId: first.course._id.toString(),
            moduleId: first.module._id.toString(),
          }),
        }
      );
      expect(res.status).toBe(202);
      expect(enqueueJob).toHaveBeenCalledTimes(1);
    });
  });

  describe("POST /api/courses/ai/[courseId]/generate-all", () => {
    it("only enqueues modules belonging to the URL course and rejects non-owners", async () => {
      const { user: owner, token: ownerToken } = await createTestUser();
      const { user: sharedUser, token: sharedToken } = await createTestUser();
      const first = await createOwnedCourse(owner._id.toString(), "Course A");
      const second = await createOwnedCourse(owner._id.toString(), "Course B");

      await Course.findByIdAndUpdate(first.course._id, {
        $push: { sharedWith: sharedUser._id },
      });

      const sharedRes = await generateAllPOST(
        buildRequest("POST", `/api/courses/ai/${first.course._id}/generate-all`, {
          token: sharedToken,
          body: {},
        }),
        { params: Promise.resolve({ courseId: first.course._id.toString() }) }
      );
      expect(sharedRes.status).toBe(404);
      expect(enqueueJob).not.toHaveBeenCalled();

      const ownerRes = await generateAllPOST(
        buildRequest("POST", `/api/courses/ai/${first.course._id}/generate-all`, {
          token: ownerToken,
          body: {},
        }),
        { params: Promise.resolve({ courseId: first.course._id.toString() }) }
      );
      expect(ownerRes.status).toBe(202);
      const data = await ownerRes.json();
      expect(data.jobs).toHaveLength(1);
      expect(data.jobs[0].moduleId).toBe(first.module._id.toString());
      expect(data.jobs[0].moduleId).not.toBe(second.module._id.toString());
    });
  });

  describe("POST /api/courses/ai/[courseId]/lessons/[lessonId]/resources", () => {
    it("rejects cross-course lessonId with 404 before provider call and preserves role behavior", async () => {
      const { user: owner, token: ownerToken } = await createTestUser();
      const { user: student, token: studentToken } = await createTestUser();
      const { user: sharedUser, token: sharedToken } = await createTestUser();
      const { token: adminToken } = await createTestUser({ role: "admin" });

      const first = await createOwnedCourse(owner._id.toString(), "Course A");
      const second = await createOwnedCourse(owner._id.toString(), "Course B");
      await Course.findByIdAndUpdate(first.course._id, {
        $push: { sharedWith: sharedUser._id },
      });
      await createTestEnrollment(first.course._id, student._id);

      // Cross-course lesson rejected for owner and admin without calling selectLearningResources
      for (const token of [ownerToken, adminToken]) {
        const res = await resourcesPOST(
          buildRequest(
            "POST",
            `/api/courses/ai/${first.course._id}/lessons/${second.lesson._id}/resources`,
            { token }
          ),
          {
            params: Promise.resolve({
              courseId: first.course._id.toString(),
              lessonId: second.lesson._id.toString(),
            }),
          }
        );
        expect(res.status).toBe(404);
      }
      expect(selectLearningResources).not.toHaveBeenCalled();

      // Enrolled non-editor gets 403
      const studentRes = await resourcesPOST(
        buildRequest(
          "POST",
          `/api/courses/ai/${first.course._id}/lessons/${first.lesson._id}/resources`,
          { token: studentToken }
        ),
        {
          params: Promise.resolve({
            courseId: first.course._id.toString(),
            lessonId: first.lesson._id.toString(),
          }),
        }
      );
      expect(studentRes.status).toBe(403);
      expect(selectLearningResources).not.toHaveBeenCalled();

      // Shared-with non-editor gets 403 without credit charge or provider call
      const sharedRes = await resourcesPOST(
        buildRequest(
          "POST",
          `/api/courses/ai/${first.course._id}/lessons/${first.lesson._id}/resources`,
          { token: sharedToken }
        ),
        {
          params: Promise.resolve({
            courseId: first.course._id.toString(),
            lessonId: first.lesson._id.toString(),
          }),
        }
      );
      expect(sharedRes.status).toBe(403);
      expect(enforceAIRateLimit).not.toHaveBeenCalled();
      expect(selectLearningResources).not.toHaveBeenCalled();

      // Editor (owner) gets 200
      const ownerRes = await resourcesPOST(
        buildRequest(
          "POST",
          `/api/courses/ai/${first.course._id}/lessons/${first.lesson._id}/resources`,
          { token: ownerToken }
        ),
        {
          params: Promise.resolve({
            courseId: first.course._id.toString(),
            lessonId: first.lesson._id.toString(),
          }),
        }
      );
      expect(ownerRes.status).toBe(200);
      expect(selectLearningResources).toHaveBeenCalledTimes(1);
    });
  });
});
