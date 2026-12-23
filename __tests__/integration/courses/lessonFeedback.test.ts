import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestModule,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import Lesson from "@/lib/models/Lesson";
import Course from "@/lib/models/Course";

jest.mock("@/lib/queue", () => ({
  enqueueJob: jest.fn().mockResolvedValue("mock-job-id-123"),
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
    model: "gpt-4",
  }),
}));

jest.mock("@/lib/ai/utils/userPreferences", () => ({
  getUserAIPreferences: jest.fn().mockResolvedValue(null),
}));

jest.mock("@/lib/ai/services/lessonContentGenerator", () => ({
  LessonContentGeneratorService: jest.fn().mockImplementation(() => ({
    async *streamLessonContent() {
      yield { type: "chunk", text: "Updated lesson content" };
      yield {
        type: "complete",
        content: "Updated lesson content",
        keyTakeaways: ["updated takeaway"],
        sources: [{ title: "New citation", url: "https://example.com/new" }],
        learningResources: [{ title: "Practice", url: "https://example.com/practice", description: "Practice this topic.", type: "exercise", requiresSignup: false }],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      };
    },
  })),
}));

jest.mock("@/lib/logger", () => ({
  captureException: jest.fn(),
}));

import { POST as generatePOST } from "@/app/api/courses/ai/[courseId]/lessons/[lessonId]/generate/route";
import { GET as lessonGET } from "@/app/api/courses/[id]/modules/[moduleId]/lessons/[lessonId]/route";
import { enforceAIRateLimit } from "@/lib/ai/rateLimit";
import { LessonContentGeneratorService } from "@/lib/ai/services/lessonContentGenerator";
import { NextResponse } from "next/server";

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

async function createLessonFixture(ownerId: string) {
  const { course } = await createTestCourse(ownerId, {
    owner: ownerId,
  });
  course.syllabusStatus = "completed";
  await course.save();

  const { module } = await createTestModule(course._id, { isPublished: true });

  const lesson = await Lesson.create({
    title: "Test Lesson",
    module: module._id,
    contentType: "text",
    content: "Original content",
    order: 0,
    isPublished: true,
    generationStatus: "completed",
    keyTakeaways: ["takeaway 1"],
    sources: [{ title: "Original citation", url: "https://example.com/old" }],
    learningResources: [{ title: "Original resource", url: "https://example.com/old", description: "Original", type: "tutorial", requiresSignup: false }],
  });

  return { course, module, lesson };
}

async function parseSseResponse(response: Response) {
  return {
    status: response.status,
    contentType: response.headers.get("Content-Type"),
    body: await response.text(),
  };
}

describe("POST /api/courses/ai/[courseId]/lessons/[lessonId]/generate", () => {
  it.each([false, true])("only reclaims expired generation attempts (expired=%s)", async expired => {
    const { user, token } = await createTestUser();
    const { course, module, lesson } = await createLessonFixture(user._id.toString());
    await Lesson.updateOne({ _id: lesson._id }, { $set: {
      content: "", generationStatus: "generating",
      updatedAt: new Date(Date.now() - (expired ? 240_000 : 1000)),
    } }, { timestamps: false });
    const read = await lessonGET(buildRequest("GET", "/api/lesson", { token }), { params: Promise.resolve({
      id: course._id.toString(), moduleId: module._id.toString(), lessonId: lesson._id.toString(),
    }) });
    expect((await read.json()).lesson.generationStatus).toBe(expired ? "failed" : "generating");
    const response = await generatePOST(buildRequest("POST", "/api/generate", { token, body: {} }), {
      params: Promise.resolve({ courseId: course._id.toString(), lessonId: lesson._id.toString() }),
    });
    expect(response.status).toBe(expired ? 200 : 409);
    if (expired) {
      expect(await response.text()).toContain("event: done");
      expect((await Lesson.findById(lesson._id))?.content).toBe("Updated lesson content");
    }
  });
  it("persists recommendations and snapshots citations and resources during streaming regeneration", async () => {
    const { user, token } = await createTestUser();
    const { course, lesson } = await createLessonFixture(user._id.toString());
    const response = await generatePOST(buildRequest("POST", "/api/generate", { token, body: { feedback: "Please add examples" } }), {
      params: Promise.resolve({ courseId: course._id.toString(), lessonId: lesson._id.toString() }),
    });
    const body = await response.text();
    expect(body).toContain('"learningResources"');
    const updated = await Lesson.findById(lesson._id);
    expect(updated?.sources?.[0].title).toBe("New citation");
    expect(updated?.learningResources?.[0].title).toBe("Practice");
    expect(updated?.previousSources?.[0].title).toBe("Original citation");
    expect(updated?.previousLearningResources?.[0].title).toBe("Original resource");
  });

  it("streams generated lesson content for course owner", async () => {
    const { user, token } = await createTestUser({ role: "user" });
    const { course, lesson } = await createLessonFixture(
      user._id.toString()
    );

    const request = buildRequest(
      "POST",
      `/api/courses/ai/${course._id}/lessons/${lesson._id}/generate`,
      { token, body: {} }
    );
    const response = await generatePOST(request, {
      params: Promise.resolve({
        courseId: course._id.toString(),
        lessonId: lesson._id.toString(),
      }),
    });
    const { status, contentType, body } = await parseSseResponse(response);

    expect(status).toBe(200);
    expect(contentType).toContain("text/event-stream");
    expect(body).toContain("event: chunk");
    expect(body).toContain("Updated lesson content");
    expect(body).toContain("event: done");
  });

  it("returns 403 for sharedWith user without charging credits, calling provider, or mutating lesson", async () => {
    const { user: owner } = await createTestUser({ role: "user" });
    const { user: sharedUser, token: sharedToken } = await createTestUser({
      role: "user",
    });
    const { course, lesson } = await createLessonFixture(
      owner._id.toString()
    );

    await Course.findByIdAndUpdate(course._id, {
      $push: { sharedWith: sharedUser._id },
    });

    const request = buildRequest(
      "POST",
      `/api/courses/ai/${course._id}/lessons/${lesson._id}/generate`,
      { token: sharedToken, body: { feedback: "Make it simpler" } }
    );
    const response = await generatePOST(request, {
      params: Promise.resolve({
        courseId: course._id.toString(),
        lessonId: lesson._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{ error: string }>(response);

    expect(status).toBe(403);
    expect(data.error).toBe("Forbidden");
    expect(enforceAIRateLimit).not.toHaveBeenCalled();
    expect(LessonContentGeneratorService).not.toHaveBeenCalled();
    const unchanged = await Lesson.findById(lesson._id);
    expect(unchanged?.content).toBe("Original content");
    expect(unchanged?.generationStatus).toBe("completed");
  });

  it("returns 403 for enrolled-only user", async () => {
    const { user: owner } = await createTestUser({ role: "user" });
    const { token: studentToken } = await createTestUser({
      role: "user",
    });
    const { course, lesson } = await createLessonFixture(
      owner._id.toString()
    );

    const request = buildRequest(
      "POST",
      `/api/courses/ai/${course._id}/lessons/${lesson._id}/generate`,
      { token: studentToken, body: {} }
    );
    const response = await generatePOST(request, {
      params: Promise.resolve({
        courseId: course._id.toString(),
        lessonId: lesson._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{ error: string }>(response);

    expect(status).toBe(403);
    expect(data.error).toBe("Forbidden");
  });

  it("returns 401 for unauthenticated user", async () => {
    const { user: owner } = await createTestUser({ role: "user" });
    const { course, lesson } = await createLessonFixture(
      owner._id.toString()
    );

    const request = buildRequest(
      "POST",
      `/api/courses/ai/${course._id}/lessons/${lesson._id}/generate`,
      { body: {} }
    );
    const response = await generatePOST(request, {
      params: Promise.resolve({
        courseId: course._id.toString(),
        lessonId: lesson._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{ error: string }>(response);

    expect(status).toBe(401);
    expect(data.error).toBe("Unauthorized");
  });

  it("returns 429 when rate limit exhausted", async () => {
    (enforceAIRateLimit as jest.Mock).mockResolvedValueOnce({
      blocked: true,
      response: NextResponse.json(
        { error: "Daily AI rate limit exceeded." },
        { status: 429 }
      ),
    });

    const { user, token } = await createTestUser({ role: "user" });
    const { course, lesson } = await createLessonFixture(
      user._id.toString()
    );

    const request = buildRequest(
      "POST",
      `/api/courses/ai/${course._id}/lessons/${lesson._id}/generate`,
      { token, body: {} }
    );
    const response = await generatePOST(request, {
      params: Promise.resolve({
        courseId: course._id.toString(),
        lessonId: lesson._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{ error: string }>(response);

    expect(status).toBe(429);
    expect(data.error).toMatch(/rate limit/i);
  });

  it("rejects a lesson from another course with 404 without calling the AI generator or modifying the lesson", async () => {
    const { user: owner, token: ownerToken } = await createTestUser({ role: "user" });
    const { token: adminToken } = await createTestUser({ role: "admin" });
    const first = await createLessonFixture(owner._id.toString());
    const second = await createLessonFixture(owner._id.toString());

    for (const token of [ownerToken, adminToken]) {
      const request = buildRequest(
        "POST",
        `/api/courses/ai/${first.course._id}/lessons/${second.lesson._id}/generate`,
        { token, body: {} }
      );
      const response = await generatePOST(request, {
        params: Promise.resolve({
          courseId: first.course._id.toString(),
          lessonId: second.lesson._id.toString(),
        }),
      });
      expect(response.status).toBe(404);
    }

    expect(LessonContentGeneratorService).not.toHaveBeenCalled();
    expect((await Lesson.findById(second.lesson._id))?.content).toBe("Original content");
  });
});

describe("GET /api/courses/[id]/modules/[moduleId]/lessons/[lessonId]", () => {
  it("returns isSharedWith in permissions for shared user", async () => {
    const { user: owner } = await createTestUser({ role: "user" });
    const { user: sharedUser, token: sharedToken } = await createTestUser({
      role: "user",
    });
    const { course, module, lesson } = await createLessonFixture(
      owner._id.toString()
    );

    await Course.findByIdAndUpdate(course._id, {
      $push: { sharedWith: sharedUser._id },
    });

    const request = buildRequest(
      "GET",
      `/api/courses/${course._id}/modules/${module._id}/lessons/${lesson._id}`,
      { token: sharedToken }
    );
    const response = await lessonGET(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        moduleId: module._id.toString(),
        lessonId: lesson._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      lesson: Record<string, unknown>;
      permissions: { canEdit: boolean; isSharedWith: boolean };
    }>(response);

    expect(status).toBe(200);
    expect(data.permissions.isSharedWith).toBe(true);
    expect(data.permissions.canEdit).toBe(false);
  });
});
