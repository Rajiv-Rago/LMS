import { NextRequest, NextResponse } from "next/server";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestModule,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { AUTHJS_SESSION_COOKIE } from "../../helpers/authjsToken";
import { Lesson, Module } from "@/lib/models";
import AIUsage from "@/lib/models/AIUsage";
import {
  LESSON_GENERATION_LEASE_MS,
  LESSON_STREAM_TIMEOUT_MS,
} from "@/lib/utils/lessonGeneration";
import {
  calculateModuleStatus,
  recalculateModuleStatus,
} from "@/lib/utils/moduleStatusUpdater";

const mockStreamImpl = jest.fn();

jest.mock("@/lib/queue", () => ({
  enqueueJob: jest.fn().mockResolvedValue("mock-job-id-123"),
}));

jest.mock("@/lib/ai/rateLimit", () => {
  const actual = jest.requireActual("@/lib/ai/rateLimit");
  return {
    ...actual,
    enforceAIRateLimit: jest.fn().mockResolvedValue({
      blocked: false,
      result: {
        allowed: true,
        limit: 50,
        used: 1,
        remaining: 49,
        cost: 1,
        resetAt: new Date().toISOString(),
        dateKey: new Date().toISOString().slice(0, 10),
      },
    }),
    addRateLimitHeaders: jest.fn(),
    refundAIRateLimit: jest.fn().mockResolvedValue(undefined),
  };
});

jest.mock("@/lib/ai/utils/providerResolver", () => ({
  resolveProvider: jest.fn().mockReturnValue({
    provider: "openai",
    apiKey: "test-key",
    model: "gpt-4o",
  }),
}));

jest.mock("@/lib/ai/utils/userPreferences", () => ({
  getUserAIPreferences: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/ai/services/lessonContentGenerator", () => ({
  LessonContentGeneratorService: jest.fn().mockImplementation(() => ({
    streamLessonContent: (...args: unknown[]) => mockStreamImpl(...args),
  })),
}));

jest.mock("@/lib/logger", () => ({
  captureException: jest.fn(),
}));

import { POST as generateLessonPOST } from "@/app/api/courses/ai/[courseId]/lessons/[lessonId]/generate/route";
import { POST as generateModulePOST } from "@/app/api/courses/ai/[courseId]/modules/[moduleId]/generate/route";
import { POST as generateAllPOST } from "@/app/api/courses/ai/[courseId]/generate-all/route";
import { enqueueJob } from "@/lib/queue";
import { enforceAIRateLimit, refundAIRateLimit } from "@/lib/ai/rateLimit";

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
  await clearTestDb();
  jest.clearAllMocks();
  mockStreamImpl.mockReset();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

async function createCourseWithModule(ownerId: string, contentStatus: "skeleton" | "failed" | "completed" = "skeleton") {
  const { course } = await createTestCourse(ownerId, { owner: ownerId });
  course.syllabusStatus = "completed";
  course.syllabusPrompt = "Topic: Systems\nLevel: intermediate";
  await course.save();

  const { module: mod } = await createTestModule(course._id, { isPublished: true });
  mod.contentStatus = contentStatus;
  await mod.save();

  return { course, mod };
}

describe("Lesson streaming generation reliability (Requirement 1 & 5)", () => {
  it("preserves completed lesson content, status, generationConfig and undo snapshot on provider failure", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "completed");

    const lesson = await Lesson.create({
      title: "Consensus",
      module: mod._id,
      contentType: "text",
      content: "Original verified lesson content",
      keyTakeaways: ["Raft uses leader election"],
      sources: [{ title: "Raft paper", url: "https://example.com/raft" }],
      previousContent: "Even earlier snapshot",
      previousKeyTakeaways: ["Earlier takeaway"],
      generationStatus: "completed",
      generationConfig: { provider: "anthropic", model: "claude-original" },
      order: 0,
      isPublished: true,
    });

    mockStreamImpl.mockImplementation(async function* () {
      yield { type: "chunk", text: "Partial stream..." };
      throw new Error("Upstream 502");
    });

    const response = await generateLessonPOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/lessons/${lesson._id}/generate`, {
        token,
        body: { feedback: "Add diagrams" },
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), lessonId: lesson._id.toString() }) }
    );

    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain("event: error");

    const reloaded = await Lesson.findById(lesson._id);
    expect(reloaded?.generationStatus).toBe("completed");
    expect(reloaded?.content).toBe("Original verified lesson content");
    expect(reloaded?.keyTakeaways).toEqual(["Raft uses leader election"]);
    expect(reloaded?.generationConfig).toEqual({
      provider: "anthropic",
      model: "claude-original",
    });
    expect(reloaded?.previousContent).toBe("Even earlier snapshot");
    expect(reloaded?.previousKeyTakeaways).toEqual(["Earlier takeaway"]);
    expect((await Module.findById(mod._id))?.contentStatus).toBe("completed");
  });

  it("preserves completed lesson on invalid/empty streamed output", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "completed");

    const lesson = await Lesson.create({
      title: "Consensus",
      module: mod._id,
      contentType: "text",
      content: "Saved lesson content",
      keyTakeaways: ["Original takeaway"],
      generationStatus: "completed",
      generationConfig: { provider: "anthropic", model: "claude-original" },
      order: 0,
      isPublished: true,
    });

    mockStreamImpl.mockImplementation(async function* () {
      yield {
        type: "complete",
        content: "   ",
        keyTakeaways: [],
        sources: [],
        learningResources: [],
      };
    });

    const response = await generateLessonPOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/lessons/${lesson._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), lessonId: lesson._id.toString() }) }
    );

    expect(await response.text()).toContain("event: error");

    const reloaded = await Lesson.findById(lesson._id);
    expect(reloaded?.generationStatus).toBe("completed");
    expect(reloaded?.content).toBe("Saved lesson content");
    expect(reloaded?.generationConfig).toEqual({
      provider: "anthropic",
      model: "claude-original",
    });
  });

  it("preserves completed lesson on stream timeout and marks skeleton lesson failed on timeout", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "completed");

    const completedLesson = await Lesson.create({
      title: "Completed Lesson",
      module: mod._id,
      contentType: "text",
      content: "Keep this content",
      keyTakeaways: ["Keep takeaway"],
      generationStatus: "completed",
      generationConfig: { provider: "gemini", model: "gemini-pro" },
      order: 0,
      isPublished: true,
    });

    const skeletonLesson = await Lesson.create({
      title: "Skeleton Lesson",
      module: mod._id,
      contentType: "text",
      content: "",
      generationStatus: "skeleton",
      order: 1,
      isPublished: true,
    });

    const realSetTimeout = global.setTimeout;
    const timeoutSpy = jest.spyOn(global, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (ms === LESSON_STREAM_TIMEOUT_MS) {
        return realSetTimeout(() => fn(...args), 25);
      }
      return realSetTimeout(fn, ms, ...args);
    }) as typeof setTimeout);

    try {
      mockStreamImpl.mockImplementation(async function* () {
        yield { type: "chunk", text: "Slow chunk..." };
        await new Promise((resolve) => realSetTimeout(resolve, 200));
        yield {
          type: "complete",
          content: "Late content that must not overwrite",
          keyTakeaways: ["Late"],
          sources: [],
          learningResources: [],
        };
      });

      const res1 = await generateLessonPOST(
        buildRequest("POST", `/api/courses/ai/${course._id}/lessons/${completedLesson._id}/generate`, {
          token,
          body: {},
        }),
        { params: Promise.resolve({ courseId: course._id.toString(), lessonId: completedLesson._id.toString() }) }
      );
      const body1 = await res1.text();
      expect(body1).toContain("timed out");

      const reloadedCompleted = await Lesson.findById(completedLesson._id);
      expect(reloadedCompleted?.generationStatus).toBe("completed");
      expect(reloadedCompleted?.content).toBe("Keep this content");
      expect(reloadedCompleted?.generationConfig).toEqual({
        provider: "gemini",
        model: "gemini-pro",
      });

      const res2 = await generateLessonPOST(
        buildRequest("POST", `/api/courses/ai/${course._id}/lessons/${skeletonLesson._id}/generate`, {
          token,
          body: {},
        }),
        { params: Promise.resolve({ courseId: course._id.toString(), lessonId: skeletonLesson._id.toString() }) }
      );
      const body2 = await res2.text();
      expect(body2).toContain("timed out");

      const reloadedSkeleton = await Lesson.findById(skeletonLesson._id);
      expect(reloadedSkeleton?.generationStatus).toBe("failed");
      expect((await Module.findById(mod._id))?.contentStatus).toBe("failed");
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("preserves completed lesson on request abort and marks never-completed lesson failed on abort", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "completed");

    const completedLesson = await Lesson.create({
      title: "Completed Lesson",
      module: mod._id,
      contentType: "text",
      content: "Original body",
      keyTakeaways: ["Original"],
      generationStatus: "completed",
      generationConfig: { provider: "anthropic", model: "claude-keep" },
      order: 0,
      isPublished: true,
    });

    const skeletonLesson = await Lesson.create({
      title: "Skeleton Lesson",
      module: mod._id,
      contentType: "text",
      content: "",
      generationStatus: "skeleton",
      order: 1,
      isPublished: true,
    });

    const abortCompleted = new AbortController();
    mockStreamImpl.mockImplementationOnce(async function* () {
      yield { type: "chunk", text: "Streaming..." };
      abortCompleted.abort();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    const req1 = new NextRequest(
      `http://localhost:3000/api/courses/ai/${course._id}/lessons/${completedLesson._id}/generate`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          Cookie: `${AUTHJS_SESSION_COOKIE}=${token}`,
        },
        body: JSON.stringify({}),
        signal: abortCompleted.signal,
      }
    );

    const res1 = await generateLessonPOST(req1, {
      params: Promise.resolve({ courseId: course._id.toString(), lessonId: completedLesson._id.toString() }),
    });
    expect(res1.status).toBe(200);
    await res1.text();
    await new Promise((resolve) => setTimeout(resolve, 60));

    const reloadedCompleted = await Lesson.findById(completedLesson._id);
    expect(reloadedCompleted?.generationStatus).toBe("completed");
    expect(reloadedCompleted?.content).toBe("Original body");
    expect(reloadedCompleted?.generationConfig).toEqual({
      provider: "anthropic",
      model: "claude-keep",
    });

    const abortSkeleton = new AbortController();
    mockStreamImpl.mockImplementationOnce(async function* () {
      yield { type: "chunk", text: "Streaming..." };
      abortSkeleton.abort();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    const req2 = new NextRequest(
      `http://localhost:3000/api/courses/ai/${course._id}/lessons/${skeletonLesson._id}/generate`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
          Cookie: `${AUTHJS_SESSION_COOKIE}=${token}`,
        },
        body: JSON.stringify({}),
        signal: abortSkeleton.signal,
      }
    );

    const res2 = await generateLessonPOST(req2, {
      params: Promise.resolve({ courseId: course._id.toString(), lessonId: skeletonLesson._id.toString() }),
    });
    expect(res2.status).toBe(200);
    await res2.text();
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(mockStreamImpl).toHaveBeenCalledTimes(2);
    const reloadedSkeleton = await Lesson.findById(skeletonLesson._id);
    expect(reloadedSkeleton?.generationStatus).toBe("failed");
    expect((await Module.findById(mod._id))?.contentStatus).toBe("failed");
  });

  it("updates module status accurately across partial failure and recovery", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "skeleton");

    const lesson1 = await Lesson.create({
      title: "Lesson 1",
      module: mod._id,
      contentType: "text",
      content: "",
      generationStatus: "skeleton",
      order: 0,
      isPublished: true,
    });
    const lesson2 = await Lesson.create({
      title: "Lesson 2",
      module: mod._id,
      contentType: "text",
      content: "",
      generationStatus: "skeleton",
      order: 1,
      isPublished: true,
    });

    // Lesson 1 fails -> module becomes failed
    mockStreamImpl.mockImplementationOnce(async function* () {
      throw new Error("Transient failure");
    });

    const failRes = await generateLessonPOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/lessons/${lesson1._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), lessonId: lesson1._id.toString() }) }
    );
    expect(await failRes.text()).toContain("event: error");
    expect((await Lesson.findById(lesson1._id))?.generationStatus).toBe("failed");
    expect((await Module.findById(mod._id))?.contentStatus).toBe("failed");

    // Lesson 1 recovers while Lesson 2 is still skeleton -> module transitions from failed to skeleton
    mockStreamImpl.mockImplementationOnce(async function* () {
      yield { type: "chunk", text: "Recovered lesson 1" };
      yield {
        type: "complete",
        content: "Recovered lesson 1",
        keyTakeaways: ["Recovered point"],
        sources: [],
        learningResources: [],
      };
    });

    const recoverRes = await generateLessonPOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/lessons/${lesson1._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), lessonId: lesson1._id.toString() }) }
    );
    expect(await recoverRes.text()).toContain("event: done");
    expect((await Lesson.findById(lesson1._id))?.generationStatus).toBe("completed");
    expect((await Module.findById(mod._id))?.contentStatus).toBe("skeleton");

    // Lesson 2 completes -> module becomes completed
    mockStreamImpl.mockImplementationOnce(async function* () {
      yield { type: "chunk", text: "Lesson 2 body" };
      yield {
        type: "complete",
        content: "Lesson 2 body",
        keyTakeaways: ["Point 2"],
        sources: [],
        learningResources: [],
      };
    });

    const completeRes = await generateLessonPOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/lessons/${lesson2._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), lessonId: lesson2._id.toString() }) }
    );
    expect(await completeRes.text()).toContain("event: done");
    expect((await Module.findById(mod._id))?.contentStatus).toBe("completed");
  });

  it("treats expired generating leases accurately in calculateModuleStatus / recalculateModuleStatus", async () => {
    const { user } = await createTestUser();
    const { mod } = await createCourseWithModule(user._id.toString(), "generating");

    const lesson = await Lesson.create({
      title: "Stuck Lesson",
      module: mod._id,
      contentType: "text",
      content: "",
      generationStatus: "generating",
      order: 0,
      isPublished: true,
    });

    // Active lease -> generating
    expect(await calculateModuleStatus(mod._id.toString())).toBe("generating");

    // Expired lease with no saved content -> failed
    await Lesson.updateOne(
      { _id: lesson._id },
      { $set: { updatedAt: new Date(Date.now() - LESSON_GENERATION_LEASE_MS - 1000) } },
      { timestamps: false }
    );
    expect(await recalculateModuleStatus(mod._id.toString())).toBe("failed");
    expect((await Module.findById(mod._id))?.contentStatus).toBe("failed");

    // Expired lease with previously saved content -> completed
    await Lesson.updateOne(
      { _id: lesson._id },
      { $set: { content: "Previously saved body" } },
      { timestamps: false }
    );
    expect(await recalculateModuleStatus(mod._id.toString())).toBe("completed");
    expect((await Module.findById(mod._id))?.contentStatus).toBe("completed");
  });
});

describe("Single-lesson credit charging", () => {
  async function requestGeneration(lessonFields: Record<string, unknown>) {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString());
    const lesson = await Lesson.create({
      title: "Consensus",
      module: mod._id,
      contentType: "text",
      order: 0,
      isPublished: true,
      ...lessonFields,
    });
    const response = await generateLessonPOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/lessons/${lesson._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), lessonId: lesson._id.toString() }) }
    );
    return { response, after: await Lesson.findById(lesson._id).lean() };
  }

  it("does not charge when the lesson is already being generated", async () => {
    const { response } = await requestGeneration({ generationStatus: "generating" });

    expect(response.status).toBe(409);
    expect(enforceAIRateLimit).not.toHaveBeenCalled();
    expect(mockStreamImpl).not.toHaveBeenCalled();
  });

  it.each([
    { generationStatus: "skeleton" },
    { generationStatus: "completed", content: "Finished lesson" },
  ])("leaves a $generationStatus lesson as it was when credits run out", async (fields) => {
    (enforceAIRateLimit as jest.Mock).mockResolvedValueOnce({
      blocked: true,
      response: NextResponse.json({ error: "Rate limited" }, { status: 429 }),
    });

    const { response, after } = await requestGeneration(fields);

    expect(response.status).toBe(429);
    expect(after).toMatchObject(fields);
    expect(mockStreamImpl).not.toHaveBeenCalled();
  });
});

describe("Module and course-wide generation credit charging (Requirement 3)", () => {
  it("charges only for pending lessons in a module with mixed states", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "failed");

    await Lesson.create([
      { title: "Done 1", module: mod._id, contentType: "text", content: "Body 1", generationStatus: "completed", order: 0, isPublished: true },
      { title: "Done 2", module: mod._id, contentType: "text", content: "Body 2", generationStatus: "completed", order: 1, isPublished: true },
      { title: "Failed 1", module: mod._id, contentType: "text", content: "", generationStatus: "failed", order: 2, isPublished: true },
      { title: "Skeleton 1", module: mod._id, contentType: "text", content: "", generationStatus: "skeleton", order: 3, isPublished: true },
      { title: "Active Gen", module: mod._id, contentType: "text", content: "", generationStatus: "generating", order: 4, isPublished: true },
    ]);

    const res = await generateModulePOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/modules/${mod._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), moduleId: mod._id.toString() }) }
    );

    expect(res.status).toBe(202);
    expect(enforceAIRateLimit).toHaveBeenCalledWith(
      user._id.toString(),
      expect.any(String),
      "credits",
      2
    );
    expect(enqueueJob).toHaveBeenCalledTimes(1);
  });

  it("returns 200 without charging or enqueueing when all lessons in a module are already completed", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "failed");

    await Lesson.create([
      { title: "Done 1", module: mod._id, contentType: "text", content: "Body 1", generationStatus: "completed", order: 0, isPublished: true },
      { title: "Done 2", module: mod._id, contentType: "text", content: "Body 2", generationStatus: "completed", order: 1, isPublished: true },
    ]);

    const res = await generateModulePOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/modules/${mod._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), moduleId: mod._id.toString() }) }
    );
    const { status, data } = await parseResponse<{ alreadyCompleted: boolean; pendingLessons: number }>(res);

    expect(status).toBe(200);
    expect(data.alreadyCompleted).toBe(true);
    expect(data.pendingLessons).toBe(0);
    expect(enforceAIRateLimit).not.toHaveBeenCalled();
    expect(enqueueJob).not.toHaveBeenCalled();
    expect((await Module.findById(mod._id))?.contentStatus).toBe("completed");
  });

  it("returns 409 without charging when remaining incomplete lessons are actively generating", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "generating");

    await Lesson.create([
      { title: "Done 1", module: mod._id, contentType: "text", content: "Body 1", generationStatus: "completed", order: 0, isPublished: true },
      { title: "Active 1", module: mod._id, contentType: "text", content: "", generationStatus: "generating", order: 1, isPublished: true },
    ]);

    const res = await generateModulePOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/modules/${mod._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), moduleId: mod._id.toString() }) }
    );

    expect(res.status).toBe(409);
    expect(enforceAIRateLimit).not.toHaveBeenCalled();
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it("generate-all charges only for pending lessons and skips modules whose lessons are all completed", async () => {
    const { user, token } = await createTestUser();
    const { course, mod: mod1 } = await createCourseWithModule(user._id.toString(), "failed");
    const { module: mod2 } = await createTestModule(course._id, { title: "Module 2", order: 1, isPublished: true });
    mod2.contentStatus = "skeleton";
    await mod2.save();
    const { module: mod3 } = await createTestModule(course._id, { title: "Module 3", order: 2, isPublished: true });
    mod3.contentStatus = "failed"; // stale status — all its lessons are actually completed
    await mod3.save();

    // mod1: 2 completed + 1 failed -> 1 credit
    await Lesson.create([
      { title: "M1L1", module: mod1._id, contentType: "text", content: "Body", generationStatus: "completed", order: 0, isPublished: true },
      { title: "M1L2", module: mod1._id, contentType: "text", content: "Body", generationStatus: "completed", order: 1, isPublished: true },
      { title: "M1L3", module: mod1._id, contentType: "text", content: "", generationStatus: "failed", order: 2, isPublished: true },
    ]);
    // mod2: 2 skeleton -> 2 credits
    await Lesson.create([
      { title: "M2L1", module: mod2._id, contentType: "text", content: "", generationStatus: "skeleton", order: 0, isPublished: true },
      { title: "M2L2", module: mod2._id, contentType: "text", content: "", generationStatus: "skeleton", order: 1, isPublished: true },
    ]);
    // mod3: 1 completed -> 0 credits, should sync status to completed and not enqueue
    await Lesson.create([
      { title: "M3L1", module: mod3._id, contentType: "text", content: "Body", generationStatus: "completed", order: 0, isPublished: true },
    ]);

    const res = await generateAllPOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/generate-all`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString() }) }
    );
    const { status, data } = await parseResponse<{ jobs: Array<{ moduleId: string }> }>(res);

    expect(status).toBe(202);
    expect(enforceAIRateLimit).toHaveBeenCalledWith(
      user._id.toString(),
      expect.any(String),
      "credits",
      3
    );
    expect(data.jobs.map((j) => j.moduleId)).toEqual([
      mod1._id.toString(),
      mod2._id.toString(),
    ]);
    expect(enqueueJob).toHaveBeenCalledTimes(2);
    expect((await Module.findById(mod3._id))?.contentStatus).toBe("completed");
  });

  it("generate-all returns 200 without charging or enqueueing when all lessons in eligible modules are already completed", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "failed");

    await Lesson.create({
      title: "Already Done",
      module: mod._id,
      contentType: "text",
      content: "Body",
      generationStatus: "completed",
      order: 0,
      isPublished: true,
    });

    const res = await generateAllPOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/generate-all`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString() }) }
    );
    const { status, data } = await parseResponse<{ jobs: unknown[] }>(res);

    expect(status).toBe(200);
    expect(data.jobs).toEqual([]);
    expect(enforceAIRateLimit).not.toHaveBeenCalled();
    expect(enqueueJob).not.toHaveBeenCalled();
    expect((await Module.findById(mod._id))?.contentStatus).toBe("completed");
  });

  it("prevents double charging on two simultaneous module generation requests", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "skeleton");

    await Lesson.create([
      { title: "L1", module: mod._id, contentType: "text", content: "", generationStatus: "skeleton", order: 0, isPublished: true },
      { title: "L2", module: mod._id, contentType: "text", content: "", generationStatus: "skeleton", order: 1, isPublished: true },
    ]);

    const invoke = () =>
      generateModulePOST(
        buildRequest("POST", `/api/courses/ai/${course._id}/modules/${mod._id}/generate`, {
          token,
          body: {},
        }),
        { params: Promise.resolve({ courseId: course._id.toString(), moduleId: mod._id.toString() }) }
      );

    const [resA, resB] = await Promise.all([invoke(), invoke()]);
    const statuses = [resA.status, resB.status].sort((a, b) => a - b);

    expect(statuses).toEqual([202, 409]);
    expect(enforceAIRateLimit).toHaveBeenCalledTimes(1);
    expect(enforceAIRateLimit).toHaveBeenCalledWith(
      user._id.toString(),
      expect.any(String),
      "credits",
      2
    );
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    expect((await Module.findById(mod._id))?.contentStatus).toBe("generating");
  });

  it("prevents double charging on two simultaneous generate-all requests and charges only for reserved modules", async () => {
    const { user, token } = await createTestUser();
    const { course, mod: mod1 } = await createCourseWithModule(user._id.toString(), "skeleton");
    const { module: mod2 } = await createTestModule(course._id, { title: "Module 2", order: 1, isPublished: true });
    mod2.contentStatus = "skeleton";
    await mod2.save();

    await Lesson.create([
      { title: "M1L1", module: mod1._id, contentType: "text", content: "", generationStatus: "skeleton", order: 0, isPublished: true },
      { title: "M2L1", module: mod2._id, contentType: "text", content: "", generationStatus: "skeleton", order: 0, isPublished: true },
      { title: "M2L2", module: mod2._id, contentType: "text", content: "", generationStatus: "skeleton", order: 1, isPublished: true },
    ]);

    const invoke = () =>
      generateAllPOST(
        buildRequest("POST", `/api/courses/ai/${course._id}/generate-all`, {
          token,
          body: {},
        }),
        { params: Promise.resolve({ courseId: course._id.toString() }) }
      );

    const [resA, resB] = await Promise.all([invoke(), invoke()]);
    const statuses = [resA.status, resB.status].sort((a, b) => a - b);

    // Either one request reserves all modules (202 + 409) or they partition disjoint modules,
    // but total charged credits across both must equal exactly 3 (never double-charged).
    const totalCharged = (enforceAIRateLimit as jest.Mock).mock.calls.reduce(
      (sum, call) => sum + (call[3] as number),
      0
    );
    expect(totalCharged).toBe(3);
    expect(enqueueJob).toHaveBeenCalledTimes(2);
    expect(statuses[0]).toBe(202);
    expect([202, 409]).toContain(statuses[1]);
  });

  it("releases module reservation when rate limit blocks and refunds credits when enqueue fails", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "failed");

    await Lesson.create([
      { title: "L1", module: mod._id, contentType: "text", content: "", generationStatus: "failed", order: 0, isPublished: true },
      { title: "L2", module: mod._id, contentType: "text", content: "", generationStatus: "skeleton", order: 1, isPublished: true },
    ]);

    // Case 1: credit check blocks -> reservation must be released back to "failed"
    (enforceAIRateLimit as jest.Mock).mockResolvedValueOnce({
      blocked: true,
      response: NextResponse.json({ error: "Rate limited" }, { status: 429 }),
    });
    const blockedRes = await generateModulePOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/modules/${mod._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), moduleId: mod._id.toString() }) }
    );
    expect(blockedRes.status).toBe(429);
    expect((await Module.findById(mod._id))?.contentStatus).toBe("failed");
    expect(enqueueJob).not.toHaveBeenCalled();

    // Case 2: enqueueJob throws after charging -> reservation released AND credits refunded
    (enqueueJob as jest.Mock).mockRejectedValueOnce(new Error("Queue offline"));
    const failRes = await generateModulePOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/modules/${mod._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), moduleId: mod._id.toString() }) }
    );
    expect(failRes.status).toBe(500);
    expect((await Module.findById(mod._id))?.contentStatus).toBe("failed");
    expect(refundAIRateLimit).toHaveBeenCalledWith(
      user._id.toString(),
      expect.any(String),
      "credits",
      2,
      expect.any(String)
    );
  });

  it("reclaims an expired module reservation lease so a crashed job cannot lock a module forever", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "skeleton");

    await Lesson.create({
      title: "L1",
      module: mod._id,
      contentType: "text",
      content: "",
      generationStatus: "skeleton",
      order: 0,
      isPublished: true,
    });

    await Module.updateOne(
      { _id: mod._id },
      {
        $set: {
          contentStatus: "generating",
          generationReservationId: "crashed-job",
          generationReservationExpiresAt: new Date(Date.now() - 1000),
        },
      }
    );

    const res = await generateModulePOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/modules/${mod._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), moduleId: mod._id.toString() }) }
    );

    expect(res.status).toBe(202);
    expect(enqueueJob).toHaveBeenCalledTimes(1);
  });

  it("does not charge for authored content, videoUrl lessons, or video lessons while charging for empty text lessons", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "skeleton");

    await Lesson.create([
      // Authored text lesson (no generationStatus, real content) -> NOT pending
      { title: "Authored Text", module: mod._id, contentType: "text", content: "Instructor notes", order: 0, isPublished: true },
      // Authored video URL lesson (no generationStatus, videoUrl set) -> NOT pending
      { title: "Authored Video URL", module: mod._id, contentType: "text", content: "", videoUrl: "https://example.com/embed", order: 1, isPublished: true },
      // Video lesson even with skeleton status -> NOT pending
      { title: "Video Lesson", module: mod._id, contentType: "video", content: "", generationStatus: "skeleton", order: 2, isPublished: true },
      // Empty text lesson with no generationStatus -> IS pending
      { title: "Empty Text", module: mod._id, contentType: "text", content: "", order: 3, isPublished: true },
      // Skeleton text lesson -> IS pending
      { title: "Skeleton Text", module: mod._id, contentType: "text", content: "", generationStatus: "skeleton", order: 4, isPublished: true },
    ]);

    const res = await generateModulePOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/modules/${mod._id}/generate`, {
        token,
        body: {},
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), moduleId: mod._id.toString() }) }
    );

    expect(res.status).toBe(202);
    expect(enforceAIRateLimit).toHaveBeenCalledWith(
      user._id.toString(),
      expect.any(String),
      "credits",
      2
    );
  });

  it("preserves authored lesson content and undefined status when explicit single-lesson generation fails", async () => {
    const { user, token } = await createTestUser();
    const { course, mod } = await createCourseWithModule(user._id.toString(), "completed");

    const authored = await Lesson.create({
      title: "Authored Lesson",
      module: mod._id,
      contentType: "text",
      content: "Handwritten by instructor",
      order: 0,
      isPublished: true,
    });

    mockStreamImpl.mockImplementationOnce(async function* () {
      throw new Error("Upstream error");
    });

    const res = await generateLessonPOST(
      buildRequest("POST", `/api/courses/ai/${course._id}/lessons/${authored._id}/generate`, {
        token,
        body: { feedback: "Expand examples" },
      }),
      { params: Promise.resolve({ courseId: course._id.toString(), lessonId: authored._id.toString() }) }
    );

    expect(await res.text()).toContain("event: error");

    const reloaded = await Lesson.findById(authored._id);
    expect(reloaded?.content).toBe("Handwritten by instructor");
    expect(reloaded?.generationStatus).toBeUndefined();
    expect((await Module.findById(mod._id))?.contentStatus).toBe("completed");
  });

  it("refundAIRateLimit atomically decrements charged usage in MongoDB and clamps at zero", async () => {
    const actualRateLimit = jest.requireActual("@/lib/ai/rateLimit") as typeof import("@/lib/ai/rateLimit");
    const { user } = await createTestUser();
    const dateKey = new Date().toISOString().slice(0, 10);

    await AIUsage.create({
      user: user._id,
      category: "credits",
      dateKey,
      count: 5,
    });

    await actualRateLimit.refundAIRateLimit(user._id.toString(), "free", "credits", 3, dateKey);
    expect((await AIUsage.findOne({ user: user._id, category: "credits", dateKey }))?.count).toBe(2);

    // Refunding more than current count clamps at 0
    await actualRateLimit.refundAIRateLimit(user._id.toString(), "free", "credits", 10, dateKey);
    expect((await AIUsage.findOne({ user: user._id, category: "credits", dateKey }))?.count).toBe(0);
  });
});
