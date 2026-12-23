import mongoose from "mongoose";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import { createTestUser } from "../../helpers/fixtures";
import { Course, Module, Lesson, Assignment } from "@/lib/models";
import type { JobHandler } from "@/lib/queue/handlers";

// --- Mocks ---

jest.mock("@/lib/ai/services/syllabusGenerator");
jest.mock("@/lib/ai/services/learningResources", () => ({ selectLearningResources: jest.fn() }));
jest.mock("@/lib/ai", () => ({ createAIProvider: jest.fn(() => ({})) }));
jest.mock("@/lib/ai/services/lessonContentGenerator");
jest.mock("@/lib/ai/utils/providerResolver");
jest.mock("@/lib/ai/utils/userPreferences");
jest.mock("@/lib/ai/utils/promptUtils");
jest.mock("@/lib/utils/aiGenerationLogger");
jest.mock("@/lib/utils/moduleStatusUpdater");
jest.mock("@/lib/notifications");
jest.mock("@/lib/logger");
jest.mock("@youtube-core/youtubeSearch");

// Must mock env BEFORE handler import reads it at module level
jest.mock("@/lib/env", () => ({
  env: {
    YOUTUBE_API_KEY: "test-youtube-key",
    MONGODB_URI: "test",
    AUTH_SECRET: "a]32charminimumtestsecretkey!!!!!",
  },
}));

import { selectLearningResources } from "@/lib/ai/services/learningResources";
import { SyllabusGeneratorService } from "@/lib/ai/services/syllabusGenerator";
import { LessonContentGeneratorService } from "@/lib/ai/services/lessonContentGenerator";
import { resolveProvider } from "@/lib/ai/utils/providerResolver";
import { getUserAIPreferences } from "@/lib/ai/utils/userPreferences";
import { extractTargetLevel, extractComplexity } from "@/lib/ai/utils/promptUtils";
import { logAIGeneration } from "@/lib/utils/aiGenerationLogger";
import {
  recalculateModuleStatus,
  markModuleCompletedIfReady,
} from "@/lib/utils/moduleStatusUpdater";
import { sendNotification } from "@/lib/notifications";
import { searchYouTubeVideos, filterAndDedup } from "@youtube-core/youtubeSearch";

const mockResolveProvider = resolveProvider as jest.MockedFunction<typeof resolveProvider>;
const mockGetUserAIPreferences = getUserAIPreferences as jest.MockedFunction<typeof getUserAIPreferences>;
const mockExtractTargetLevel = extractTargetLevel as jest.MockedFunction<typeof extractTargetLevel>;
const mockLogAIGeneration = logAIGeneration as jest.MockedFunction<typeof logAIGeneration>;
const mockRecalculateModuleStatus = recalculateModuleStatus as jest.MockedFunction<typeof recalculateModuleStatus>;
const mockMarkModuleCompletedIfReady = markModuleCompletedIfReady as jest.MockedFunction<typeof markModuleCompletedIfReady>;
const mockSendNotification = sendNotification as jest.MockedFunction<typeof sendNotification>;
const mockSearchYouTubeVideos = searchYouTubeVideos as jest.MockedFunction<typeof searchYouTubeVideos>;
const mockFilterAndDedup = filterAndDedup as jest.MockedFunction<typeof filterAndDedup>;

// Syllabus mock
const mockGenerateSyllabus = jest.fn();
(SyllabusGeneratorService as jest.MockedClass<typeof SyllabusGeneratorService>).prototype.generateSyllabus = mockGenerateSyllabus;

// Lesson content mock
const mockGenerateLessonContent = jest.fn();
(LessonContentGeneratorService as jest.MockedClass<typeof LessonContentGeneratorService>).prototype.generateLessonContent = mockGenerateLessonContent;

// --- Test data ---

function makeSyllabus(includeVideos = false) {
  return {
    courseTitle: "TypeScript Fundamentals",
    courseDescription: "Learn TypeScript from scratch",
    modules: [
      {
        title: "Module 1: Basics",
        description: "TypeScript basics",
        order: 0,
        lessons: [
          { title: "Lesson 1.1: Types", outline: "Basic types", order: 0, contentType: "text" as const },
          includeVideos
            ? { title: "Lesson 1.2: Setup", outline: "Setup guide", order: 1, contentType: "video" as const, videoSearchQuery: "typescript setup tutorial" }
            : { title: "Lesson 1.2: Variables", outline: "Variables", order: 1, contentType: "text" as const },
        ],
      },
      {
        title: "Module 2: Advanced",
        description: "Advanced TypeScript",
        order: 1,
        lessons: [
          { title: "Lesson 2.1: Generics", outline: "Generics intro", order: 0, contentType: "text" as const },
          includeVideos
            ? { title: "Lesson 2.2: Patterns", outline: "Design patterns", order: 1, contentType: "video" as const, videoSearchQuery: "typescript design patterns" }
            : { title: "Lesson 2.2: Interfaces", outline: "Interfaces", order: 1, contentType: "text" as const },
        ],
      },
    ],
  };
}

const youtubeResult = {
  videoId: "yt123",
  channelName: "TestChannel",
  channelId: "ch1",
  thumbnailUrl: "http://thumb.jpg",
  viewCount: 1000,
  publishedAt: "2025-01-01",
  duration: "PT10M",
  title: "Test Video",
};

// --- Test suite ---

let syllabusHandler: JobHandler;
let moduleContentHandler: JobHandler;
let lessonContentHandler: JobHandler;
let testUserId: string;

beforeAll(async () => {
  await connectTestDb();
  const { getHandler, handlersReady } = await import("@/lib/queue/handlers");
  await handlersReady;
  syllabusHandler = getHandler("ai.generate-syllabus")!;
  moduleContentHandler = getHandler("ai.generate-module-content")!;
  lessonContentHandler = getHandler("ai.generate-lesson-content")!;
});

beforeEach(async () => {
  await clearTestDb();
  jest.clearAllMocks();
  (selectLearningResources as jest.Mock).mockResolvedValue([{ title: "Practice", url: "https://example.com/practice", description: "Practice this topic.", type: "exercise", requiresSignup: false }]);

  const { user } = await createTestUser({ role: "admin" });
  testUserId = user._id.toString();

  // Default mock returns
  mockResolveProvider.mockReturnValue({
    provider: "openai" as const,
    apiKey: "test-key",
    model: "gpt-4",
    providerDisplayName: "OpenAI",
  });

  mockGetUserAIPreferences.mockResolvedValue(undefined);
  mockExtractTargetLevel.mockReturnValue("beginner");
  (extractComplexity as jest.Mock).mockReturnValue("deep");
  mockLogAIGeneration.mockResolvedValue(undefined);
  mockRecalculateModuleStatus.mockResolvedValue("completed");
  mockMarkModuleCompletedIfReady.mockResolvedValue(true);
  mockSendNotification.mockResolvedValue(undefined);

  mockGenerateSyllabus.mockResolvedValue({
    syllabus: makeSyllabus(false),
    usage: { promptTokens: 100, completionTokens: 200, totalTokens: 300 },
  });

  mockSearchYouTubeVideos.mockResolvedValue([youtubeResult]);
  mockFilterAndDedup.mockImplementation((input: unknown) => input as typeof youtubeResult[]);

  mockGenerateLessonContent.mockResolvedValue({
    content: { content: "Generated lesson content...", keyTakeaways: ["Key point 1", "Key point 2"], sources: [{ title: "Citation", url: "https://example.com/source" }], learningResources: [{ title: "Practice", url: "https://example.com/practice", description: "Practice this topic.", type: "exercise", requiresSignup: false }] },
    usage: { promptTokens: 100, completionTokens: 200, totalTokens: 300 },
  });
});

afterAll(async () => {
  await disconnectTestDb();
});

// ──────── ai.generate-syllabus ────────

describe("ai.generate-syllabus handler", () => {
  it("persists full-length course details together with maximum request metadata", async () => {
    const topic = "T".repeat(500);
    const additionalContext = "学".repeat(20_000);
    const knowledgeProfile = "K".repeat(5_000);
    const estimatedDuration = "D".repeat(100);
    const result = await syllabusHandler({
      topic, additionalContext, knowledgeProfile, estimatedDuration,
      targetLevel: "advanced", complexity: "deep", passingScore: 100,
      userId: testUserId,
    });
    const course = await Course.findById(result.courseId);
    expect(course).not.toBeNull();
    expect(course!.syllabusPrompt).toContain(`Context: ${additionalContext}`);
    expect(course!.syllabusPrompt).toContain(`Knowledge Profile: ${knowledgeProfile}`);
    expect(course!.syllabusPrompt!.length).toBeGreaterThan(25_000);
    expect(course!.modules).toHaveLength(2);
    expect(await Lesson.countDocuments({ module: { $in: course!.modules } })).toBe(4);
    expect(mockGenerateSyllabus).toHaveBeenCalledWith(expect.objectContaining({ additionalContext, knowledgeProfile }));
    expect(mockSendNotification).toHaveBeenCalledWith(expect.objectContaining({ type: "ai.generation.completed" }));
  });

  it("persists the learner plan and reuses it for module and lesson generation", async () => {
    const learnerProfile = {
      goals: ["Automate payroll"], startingLevel: "beginner", selfReportedLevel: "unsure",
      observedStrengths: [], observedGaps: ["Files"], assumptions: ["Tentative"], assessmentSkipped: false,
    };
    const result = await syllabusHandler({
      topic: "Python", targetLevel: "beginner", complexity: "deep", estimatedDuration: "6 hours",
      learnerProfile, userId: testUserId,
    });
    const course = await Course.findById(result.courseId);
    expect(course!.learnerProfile).toEqual(learnerProfile);
    expect(mockGenerateSyllabus).toHaveBeenCalledWith(expect.objectContaining({ learnerProfile, targetLevel: "beginner", complexity: "deep" }));
    const moduleId = course!.modules[0].toString();
    await moduleContentHandler({ courseId: result.courseId, moduleId, userId: testUserId });
    expect(mockGenerateLessonContent).toHaveBeenCalledWith(expect.objectContaining({ learnerProfile, targetLevel: "beginner", courseDepth: "deep" }), expect.any(Array));
    const lesson = await Lesson.findOne({ module: moduleId });
    mockGenerateLessonContent.mockClear();
    await lessonContentHandler({ courseId: result.courseId, lessonId: lesson!._id.toString(), userId: testUserId });
    expect(mockGenerateLessonContent).toHaveBeenCalledWith(expect.objectContaining({ learnerProfile, targetLevel: "beginner", courseDepth: "deep" }), expect.any(Array));
  });

  it("creates course with modules and lessons", async () => {
    const result = await syllabusHandler({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
      userId: testUserId,
    });

    expect(result.courseId).toBeDefined();

    const course = await Course.findById(result.courseId);
    expect(course).not.toBeNull();
    expect(course!.title).toBe("TypeScript Fundamentals");
    expect(course!.owner!.toString()).toBe(testUserId);
    expect(course!.syllabusStatus).toBe("completed");

    const modules = await Module.find({ course: course!._id }).sort({ order: 1 });
    expect(modules).toHaveLength(2);
    expect(modules[0].title).toBe("Module 1: Basics");
    expect(modules[1].title).toBe("Module 2: Advanced");

    const allLessons = await Lesson.find({
      module: { $in: modules.map((m) => m._id) },
    });
    expect(allLessons).toHaveLength(4);
    for (const lesson of allLessons) {
      expect(lesson.learningResources).toEqual([expect.objectContaining({ title: "Practice" })]);
    }
    expect(selectLearningResources).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ courseTitle: "TypeScript Fundamentals", lessonTitle: "Lesson 1.1: Types", targetLevel: "beginner", lessonOutline: "Basic types" }));
  });

  it("fills video lessons with YouTube data when includeVideos is true", async () => {
    mockGenerateSyllabus.mockResolvedValue({
      syllabus: makeSyllabus(true),
      usage: { promptTokens: 100, completionTokens: 200, totalTokens: 300 },
    });

    const result = await syllabusHandler({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
      includeVideos: true,
      userId: testUserId,
    });

    const course = await Course.findById(result.courseId);
    const modules = await Module.find({ course: course!._id });
    const videoLessons = await Lesson.find({
      module: { $in: modules.map((m) => m._id) },
      contentType: "video",
    });

    expect(videoLessons.length).toBeGreaterThan(0);
    for (const lesson of videoLessons) {
      expect(lesson.youtubeMetadata?.videoId).toBe("yt123");
      expect(lesson.videoUrl).toContain("yt123");
      expect(lesson.generationStatus).toBe("completed");
    }
  });

  it("falls back video to text when no YouTube results", async () => {
    mockGenerateSyllabus.mockResolvedValue({
      syllabus: makeSyllabus(true),
      usage: { promptTokens: 100, completionTokens: 200, totalTokens: 300 },
    });
    mockFilterAndDedup.mockReturnValue([]);

    const result = await syllabusHandler({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
      includeVideos: true,
      userId: testUserId,
    });

    const course = await Course.findById(result.courseId);
    const modules = await Module.find({ course: course!._id });

    // Video lessons should have fallen back to text
    const lessons = await Lesson.find({
      module: { $in: modules.map((m) => m._id) },
    });

    const originalVideoLessons = lessons.filter((l) =>
      l.title === "Lesson 1.2: Setup" || l.title === "Lesson 2.2: Patterns"
    );

    for (const lesson of originalVideoLessons) {
      expect(lesson.contentType).toBe("text");
      expect(lesson.generationStatus).toBe("skeleton");
    }
  });

  it("handles YouTube search error gracefully", async () => {
    mockGenerateSyllabus.mockResolvedValue({
      syllabus: makeSyllabus(true),
      usage: { promptTokens: 100, completionTokens: 200, totalTokens: 300 },
    });
    mockSearchYouTubeVideos.mockRejectedValue(new Error("YouTube API error"));

    const result = await syllabusHandler({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
      includeVideos: true,
      userId: testUserId,
    });

    expect(result.courseId).toBeDefined();

    const course = await Course.findById(result.courseId);
    const modules = await Module.find({ course: course!._id });
    const lessons = await Lesson.find({
      module: { $in: modules.map((m) => m._id) },
    });

    const originalVideoLessons = lessons.filter((l) =>
      l.title === "Lesson 1.2: Setup" || l.title === "Lesson 2.2: Patterns"
    );

    for (const lesson of originalVideoLessons) {
      expect(lesson.contentType).toBe("text");
      expect(lesson.generationStatus).toBe("skeleton");
    }
  });

  it("throws when provider resolution fails", async () => {
    mockResolveProvider.mockReturnValue(null);

    await expect(
      syllabusHandler({
        topic: "TypeScript",
        targetLevel: "beginner",
        estimatedDuration: "4 weeks",
        userId: testUserId,
      })
    ).rejects.toThrow("AI service is temporarily unavailable");
  });

  it("sends notification on completion", async () => {
    await syllabusHandler({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
      userId: testUserId,
    });

    expect(mockSendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: testUserId,
        type: "ai.generation.completed",
        title: "Course generated",
      })
    );
  });

  it("logs AI generation", async () => {
    await syllabusHandler({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
      userId: testUserId,
    });

    expect(mockLogAIGeneration).toHaveBeenCalledWith(
      expect.objectContaining({
        user: testUserId,
        generationType: "syllabus",
        provider: "openai",
        status: "completed",
      })
    );
  });

  it("does not create partial courses when syllabus generation throws validation error", async () => {
    mockGenerateSyllabus.mockRejectedValueOnce(
      new Error("Invalid syllabus structure: Syllabus must contain at least one module")
    );

    await expect(
      syllabusHandler({
        topic: "TypeScript",
        targetLevel: "beginner",
        estimatedDuration: "4 weeks",
        userId: testUserId,
      })
    ).rejects.toThrow("Invalid syllabus structure");

    expect(await Course.countDocuments({})).toBe(0);
    expect(await Module.countDocuments({})).toBe(0);
    expect(await Lesson.countDocuments({})).toBe(0);
  });

  it("cleans up only partial records on persistence failure and retry produces exactly one course", async () => {
    // Pre-existing unrelated course must never be touched by failure cleanup
    const existingCourse = await Course.create({
      title: "Unrelated Existing Course",
      description: "Must remain intact",
      instructor: testUserId,
      owner: testUserId,
      syllabusStatus: "completed",
      isPublished: true,
    });

    const jobId = new mongoose.Types.ObjectId().toString();
    const createSpy = jest
      .spyOn(Assignment, "create")
      .mockRejectedValueOnce(new Error("DB write failed"));

    try {
      await expect(
        syllabusHandler({
          topic: "TypeScript",
          targetLevel: "beginner",
          estimatedDuration: "4 weeks",
          userId: testUserId,
          jobId,
        })
      ).rejects.toThrow("DB write failed");

      // Partial attempt's course, modules, lessons, and assignments must be removed
      expect(await Course.findById(jobId)).toBeNull();
      expect(await Course.findById(existingCourse._id)).not.toBeNull();
      expect(await Module.countDocuments({})).toBe(0);
      expect(await Lesson.countDocuments({})).toBe(0);
      expect(await Assignment.countDocuments({})).toBe(0);
    } finally {
      createSpy.mockRestore();
    }

    // Retry with the same jobId succeeds and produces exactly one new course
    const retryResult = await syllabusHandler({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
      userId: testUserId,
      jobId,
    });

    expect(retryResult.courseId).toBe(jobId);
    const createdCourses = await Course.find({
      owner: testUserId,
      _id: { $ne: existingCourse._id },
    });
    expect(createdCourses).toHaveLength(1);
    expect(createdCourses[0].syllabusStatus).toBe("completed");
    expect(await Module.countDocuments({ course: createdCourses[0]._id })).toBe(2);
  });

  it("handles hard-crash leftover course tied to jobId without creating duplicates on retry", async () => {
    const jobId = new mongoose.Types.ObjectId().toString();

    // Simulate a hard crash that left an incomplete course + module + lesson in DB
    const crashedCourse = await Course.create({
      _id: new mongoose.Types.ObjectId(jobId),
      title: "Crashed Partial",
      description: "Incomplete",
      instructor: testUserId,
      owner: testUserId,
      syllabusStatus: "generating",
      isPublished: true,
    });
    const crashedMod = await Module.create({
      title: "Orphan Module",
      course: crashedCourse._id,
      order: 0,
      contentStatus: "skeleton",
      isPublished: true,
    });
    await Lesson.create({
      title: "Orphan Lesson",
      module: crashedMod._id,
      contentType: "text",
      content: "",
      order: 0,
      generationStatus: "skeleton",
      isPublished: true,
    });

    // Retry with the same jobId cleans up the partial records and creates exactly 1 completed course
    const firstRetry = await syllabusHandler({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
      userId: testUserId,
      jobId,
    });

    expect(firstRetry.courseId).toBe(jobId);
    expect(await Course.countDocuments({ owner: testUserId })).toBe(1);
    const completedCourse = await Course.findById(jobId);
    expect(completedCourse?.syllabusStatus).toBe("completed");
    expect(await Module.countDocuments({ course: jobId })).toBe(2);

    // Simulate a crash AFTER course completed but before job status was saved:
    // another retry returns the existing completed course without calling AI again
    mockGenerateSyllabus.mockClear();
    const secondRetry = await syllabusHandler({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
      userId: testUserId,
      jobId,
    });
    expect(secondRetry.courseId).toBe(jobId);
    expect(mockGenerateSyllabus).not.toHaveBeenCalled();
    expect(await Course.countDocuments({ owner: testUserId })).toBe(1);
  });

  it("bounds derived Module Test assignment titles to 200 characters for long module titles", async () => {
    const longTitle = "A".repeat(200);
    mockGenerateSyllabus.mockResolvedValueOnce({
      syllabus: {
        courseTitle: "Long Title Course",
        courseDescription: "Tests derived assignment title bounds",
        modules: [
          {
            title: longTitle,
            description: "Desc",
            order: 0,
            lessons: [{ title: "L1", outline: "O1", order: 0 }],
          },
        ],
      },
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });

    const result = await syllabusHandler({
      topic: "Long Titles",
      targetLevel: "beginner",
      estimatedDuration: "1 week",
      userId: testUserId,
    });

    const assignments = await Assignment.find({ course: result.courseId });
    expect(assignments).toHaveLength(1);
    expect(assignments[0].title.length).toBeLessThanOrEqual(200);
    expect(assignments[0].title.endsWith(" — Module Test")).toBe(true);
  });

  it("recalculates module status after YouTube video lessons are filled", async () => {
    mockGenerateSyllabus.mockResolvedValueOnce({
      syllabus: makeSyllabus(true),
      usage: { promptTokens: 100, completionTokens: 200, totalTokens: 300 },
    });

    await syllabusHandler({
      topic: "TypeScript",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
      includeVideos: true,
      userId: testUserId,
    });

    expect(mockRecalculateModuleStatus).toHaveBeenCalledTimes(2);
  });
});

// ──────── ai.generate-module-content ────────

describe("ai.generate-module-content handler", () => {
  let courseId: string;
  let moduleId: string;

  beforeEach(async () => {
    const course = await Course.create({
      title: "Test Course",
      description: "A test course",
      instructor: testUserId,
      owner: testUserId,
      syllabusStatus: "completed",
      syllabusPrompt: "Topic: TypeScript\nLevel: beginner\nDuration: 4 weeks",
      isPublished: true,
    });
    courseId = course._id.toString();

    const mod = await Module.create({
      title: "Test Module",
      description: "A test module",
      course: course._id,
      order: 0,
      contentStatus: "skeleton",
      isPublished: true,
    });
    moduleId = mod._id.toString();

    for (let i = 0; i < 3; i++) {
      const lesson = await Lesson.create({
        title: `Lesson ${i + 1}`,
        module: mod._id,
        contentType: "text",
        content: "",
        order: i,
        generationStatus: "skeleton",
        lessonOutline: `Outline for lesson ${i + 1}`,
        isPublished: true,
      });
      mod.lessons = [...(mod.lessons || []), lesson._id];
    }
    await mod.save();
  });

  it("generates content for all lessons in module", async () => {
    const result = await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    expect(result.totalLessons).toBe(3);
    expect(result.failedLessons).toBe(0);
    expect(result.moduleId).toBe(moduleId);
    expect(result.durationMs).toBeDefined();

    const lessons = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    for (const lesson of lessons) {
      expect(lesson.generationStatus).toBe("completed");
      expect(lesson.content).toBe("Generated lesson content...");
      expect(lesson.keyTakeaways).toEqual(["Key point 1", "Key point 2"]);
      expect(lesson.sources?.[0].title).toBe("Citation");
      expect(lesson.learningResources?.[0].title).toBe("Practice");
    }
  });

  it("marks individual lessons failed without aborting", async () => {
    mockGenerateLessonContent
      .mockResolvedValueOnce({
        content: { content: "Content 1", keyTakeaways: ["KT1"] },
        usage: { promptTokens: 100, completionTokens: 200, totalTokens: 300 },
      })
      .mockRejectedValueOnce(new Error("Generation failed"))
      .mockResolvedValueOnce({
        content: { content: "Content 3", keyTakeaways: ["KT3"] },
        usage: { promptTokens: 100, completionTokens: 200, totalTokens: 300 },
      });

    const result = await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    expect(result.failedLessons).toBe(1);

    const lessons = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    expect(lessons[0].generationStatus).toBe("completed");
    expect(lessons[1].generationStatus).toBe("failed");
    expect(lessons[2].generationStatus).toBe("completed");
  });

  it("throws Course not found for wrong owner", async () => {
    const otherId = new mongoose.Types.ObjectId().toString();

    await expect(
      moduleContentHandler({
        courseId,
        moduleId,
        userId: otherId,
      })
    ).rejects.toThrow("Course not found");
  });

  it("throws Module not found for invalid module", async () => {
    const fakeModuleId = new mongoose.Types.ObjectId().toString();

    await expect(
      moduleContentHandler({
        courseId,
        moduleId: fakeModuleId,
        userId: testUserId,
      })
    ).rejects.toThrow("Module not found");
  });

  it("throws when provider resolution fails", async () => {
    mockResolveProvider.mockReturnValue(null);

    await expect(
      moduleContentHandler({
        courseId,
        moduleId,
        userId: testUserId,
      })
    ).rejects.toThrow("AI service is temporarily unavailable");
  });

  it("calls recalculateModuleStatus in finally block", async () => {
    await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    expect(mockRecalculateModuleStatus).toHaveBeenCalledWith(moduleId);
  });

  it("calls recalculateModuleStatus even on failure", async () => {
    mockGenerateLessonContent.mockRejectedValue(new Error("All fail"));

    await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    expect(mockRecalculateModuleStatus).toHaveBeenCalledWith(moduleId);
  });

  it("sends notification on completion", async () => {
    await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    expect(mockSendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: testUserId,
        type: "ai.generation.completed",
      })
    );
  });

  it("skips completed lessons on retry and feeds their keyTakeaways into context for later lessons", async () => {
    const lessons = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    await Lesson.findByIdAndUpdate(lessons[0]._id, {
      content: "Original completed lesson 1",
      keyTakeaways: ["Completed takeaway A", "Completed takeaway B"],
      generationStatus: "completed",
      generationConfig: { provider: "anthropic", model: "claude-keep" },
    });
    await Lesson.findByIdAndUpdate(lessons[1]._id, {
      generationStatus: "failed",
    });
    // lessons[2] remains "skeleton"

    mockGenerateLessonContent
      .mockResolvedValueOnce({
        content: { content: "Recovered lesson 2", keyTakeaways: ["Lesson 2 takeaway"] },
        usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
      })
      .mockResolvedValueOnce({
        content: { content: "Generated lesson 3", keyTakeaways: ["Lesson 3 takeaway"] },
        usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
      });

    const result = await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    expect(mockGenerateLessonContent).toHaveBeenCalledTimes(2);
    expect(mockGenerateLessonContent.mock.calls[0][0]).toMatchObject({
      lessonTitle: "Lesson 2",
      previousLessonsSummary: expect.stringContaining("Completed takeaway A; Completed takeaway B"),
    });
    expect(mockGenerateLessonContent.mock.calls[1][0]).toMatchObject({
      lessonTitle: "Lesson 3",
      previousLessonsSummary: expect.stringContaining("Completed takeaway A; Completed takeaway B"),
    });
    expect(mockGenerateLessonContent.mock.calls[1][0].previousLessonsSummary).toContain(
      "Lesson 2 takeaway"
    );

    const updated = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    expect(updated[0].content).toBe("Original completed lesson 1");
    expect(updated[0].generationConfig).toEqual({ provider: "anthropic", model: "claude-keep" });
    expect(updated[1].content).toBe("Recovered lesson 2");
    expect(updated[1].generationStatus).toBe("completed");
    expect(updated[2].content).toBe("Generated lesson 3");
    expect(updated[2].generationStatus).toBe("completed");
    expect(result.failedLessons).toBe(0);
    expect(result.skippedLessons).toBe(1);
  });

  it("skips actively generating lessons without clobbering them while retrying expired leases", async () => {
    const lessons = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    // Lesson 1: actively generating (fresh updatedAt)
    await Lesson.findByIdAndUpdate(lessons[0]._id, {
      generationStatus: "generating",
    });
    // Lesson 2: expired generating lease
    await Lesson.updateOne(
      { _id: lessons[1]._id },
      {
        $set: {
          generationStatus: "generating",
          updatedAt: new Date(Date.now() - 240_000),
        },
      },
      { timestamps: false }
    );
    // Lesson 3: completed
    await Lesson.findByIdAndUpdate(lessons[2]._id, {
      content: "Done 3",
      keyTakeaways: ["KT3"],
      generationStatus: "completed",
    });

    const result = await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    expect(mockGenerateLessonContent).toHaveBeenCalledTimes(1);
    expect(mockGenerateLessonContent.mock.calls[0][0].lessonTitle).toBe("Lesson 2");
    expect(result.skippedLessons).toBe(2);

    const updated = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    expect(updated[0].generationStatus).toBe("generating");
    expect(updated[1].generationStatus).toBe("completed");
    expect(updated[2].generationStatus).toBe("completed");
  });

  it("does not overwrite module generationConfig when all lessons are already completed", async () => {
    await Lesson.updateMany(
      { module: moduleId },
      { $set: { content: "Already done", generationStatus: "completed" } }
    );
    await Module.findByIdAndUpdate(moduleId, {
      contentStatus: "completed",
      generationConfig: { provider: "anthropic", model: "claude-keep" },
    });

    const result = await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    expect(mockGenerateLessonContent).not.toHaveBeenCalled();
    expect(result.skippedLessons).toBe(3);
    expect(mockRecalculateModuleStatus).toHaveBeenCalledWith(moduleId);
    const mod = await Module.findById(moduleId);
    expect(mod?.generationConfig).toEqual({ provider: "anthropic", model: "claude-keep" });
  });

  it("accepts its own module reservationTimestamp and rejects a conflicting active reservation", async () => {
    const reserveTimestamp = new Date();
    await Module.updateOne(
      { _id: moduleId },
      { $set: { contentStatus: "generating", updatedAt: reserveTimestamp } },
      { timestamps: false }
    );

    // Different caller without matching reservationTimestamp is rejected without clobbering status
    await expect(
      moduleContentHandler({
        courseId,
        moduleId,
        userId: testUserId,
      })
    ).rejects.toThrow("Module is already being generated");
    expect(mockRecalculateModuleStatus).not.toHaveBeenCalled();
    expect((await Module.findById(moduleId))?.contentStatus).toBe("generating");

    // Matching reservationTimestamp is accepted
    const result = await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
      reservationTimestamp: reserveTimestamp.toISOString(),
    });
    expect(result.failedLessons).toBe(0);
    expect(mockGenerateLessonContent).toHaveBeenCalledTimes(3);
  });

  it("restores a previously completed lesson with an expired generating lease to completed with original generationConfig on retry failure", async () => {
    const lessons = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    await Lesson.updateOne(
      { _id: lessons[0]._id },
      {
        $set: {
          content: "Original saved lesson 1",
          keyTakeaways: ["Saved KT1"],
          generationStatus: "generating",
          generationConfig: { provider: "anthropic", model: "claude-original" },
          updatedAt: new Date(Date.now() - 240_000),
        },
      },
      { timestamps: false }
    );
    await Lesson.updateMany(
      { _id: { $in: [lessons[1]._id, lessons[2]._id] } },
      { $set: { content: "Done", generationStatus: "completed" } }
    );

    mockGenerateLessonContent.mockRejectedValueOnce(new Error("Upstream 503"));

    await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    const reloaded = await Lesson.findById(lessons[0]._id);
    expect(reloaded?.generationStatus).toBe("completed");
    expect(reloaded?.content).toBe("Original saved lesson 1");
    expect(reloaded?.generationConfig).toEqual({
      provider: "anthropic",
      model: "claude-original",
    });
  });

  it("leaves authored lessons and video lessons untouched while generating skeleton and empty text lessons", async () => {
    const lessons = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    // Lesson 1: authored text lesson (no generationStatus, real content)
    await Lesson.updateOne(
      { _id: lessons[0]._id },
      {
        $set: { content: "Instructor authored body" },
        $unset: { generationStatus: 1 },
      }
    );
    // Lesson 2: video lesson
    await Lesson.updateOne(
      { _id: lessons[1]._id },
      {
        $set: { contentType: "video", content: "", generationStatus: "skeleton" },
      }
    );
    // Lesson 3: empty text lesson without generationStatus -> eligible!
    await Lesson.updateOne(
      { _id: lessons[2]._id },
      {
        $set: { contentType: "text", content: "" },
        $unset: { generationStatus: 1 },
      }
    );

    const result = await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    expect(mockGenerateLessonContent).toHaveBeenCalledTimes(1);
    expect(mockGenerateLessonContent.mock.calls[0][0].lessonTitle).toBe("Lesson 3");
    expect(result.skippedLessons).toBe(2);

    const updated = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    expect(updated[0].content).toBe("Instructor authored body");
    expect(updated[0].generationStatus).toBeUndefined();
    expect(updated[1].contentType).toBe("video");
    expect(updated[1].generationStatus).toBe("skeleton");
    expect(updated[2].generationStatus).toBe("completed");
  });

  it("skips lessons whose resource refresh is in progress", async () => {
    const lessons = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    await Lesson.findByIdAndUpdate(lessons[0]._id, {
      resourceRefreshStartedAt: new Date(),
    });

    const result = await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    expect(mockGenerateLessonContent).toHaveBeenCalledTimes(2);
    expect(result.skippedLessons).toBe(1);
    const first = await Lesson.findById(lessons[0]._id);
    expect(first?.generationStatus).toBe("skeleton");
  });

  it("sends a partial-failure notification with failed lesson count when some lessons fail", async () => {
    mockGenerateLessonContent
      .mockResolvedValueOnce({
        content: { content: "Content 1", keyTakeaways: ["KT1"] },
        usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
      })
      .mockRejectedValueOnce(new Error("Failure 1"))
      .mockRejectedValueOnce(new Error("Failure 2"));

    await moduleContentHandler({
      courseId,
      moduleId,
      userId: testUserId,
    });

    expect(mockSendNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: testUserId,
        type: "ai.generation.partial_failure",
        title: expect.stringMatching(/failures/i),
        message: expect.stringContaining("2 failed lessons"),
      })
    );
  });
});

// ──────── ai.generate-lesson-content ────────

describe("ai.generate-lesson-content handler", () => {
  let courseId: string;
  let moduleId: string;
  let thirdLessonId: string;

  beforeEach(async () => {
    const course = await Course.create({
      title: "Test Course",
      description: "A test course",
      instructor: testUserId,
      owner: testUserId,
      syllabusStatus: "completed",
      syllabusPrompt: "Topic: TypeScript\nLevel: beginner\nDuration: 4 weeks",
      isPublished: true,
    });
    courseId = course._id.toString();

    const mod = await Module.create({
      title: "Test Module",
      description: "A test module",
      course: course._id,
      order: 0,
      contentStatus: "skeleton",
      isPublished: true,
    });
    moduleId = mod._id.toString();

    // First two lessons completed with keyTakeaways
    await Lesson.create({
      title: "Lesson 1",
      module: mod._id,
      contentType: "text",
      content: "Lesson 1 content",
      order: 0,
      generationStatus: "completed",
      keyTakeaways: ["Takeaway 1A", "Takeaway 1B"],
      isPublished: true,
    });

    await Lesson.create({
      title: "Lesson 2",
      module: mod._id,
      contentType: "text",
      content: "Lesson 2 content",
      order: 1,
      generationStatus: "completed",
      keyTakeaways: ["Takeaway 2A"],
      isPublished: true,
    });

    // Third lesson as skeleton
    const third = await Lesson.create({
      title: "Lesson 3",
      module: mod._id,
      contentType: "text",
      content: "",
      order: 2,
      generationStatus: "skeleton",
      lessonOutline: "Third lesson outline",
      isPublished: true,
    });
    thirdLessonId = third._id.toString();
  });

  it("generates content for single lesson", async () => {
    const result = await lessonContentHandler({
      courseId,
      lessonId: thirdLessonId,
      userId: testUserId,
    });

    expect(result.lessonId).toBe(thirdLessonId);
    expect(result.durationMs).toBeDefined();

    const lesson = await Lesson.findById(thirdLessonId);
    expect(lesson!.generationStatus).toBe("completed");
    expect(lesson!.content).toBe("Generated lesson content...");
    expect(lesson!.keyTakeaways).toEqual(["Key point 1", "Key point 2"]);
    expect(lesson!.sources?.[0].title).toBe("Citation");
    expect(lesson!.learningResources?.[0].title).toBe("Practice");
    expect(result.learningResources).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Practice" })]));
  });

  it("includes previous lessons summary as context", async () => {
    await lessonContentHandler({
      courseId,
      lessonId: thirdLessonId,
      userId: testUserId,
    });

    expect(mockGenerateLessonContent).toHaveBeenCalledWith(
      expect.objectContaining({
        previousLessonsSummary: expect.stringContaining("Takeaway 1A"),
      }),
      []
    );

    expect(mockGenerateLessonContent).toHaveBeenCalledWith(
      expect.objectContaining({
        previousLessonsSummary: expect.stringContaining("Takeaway 2A"),
      }),
      []
    );
  });

  it("passes feedback for regeneration", async () => {
    // Give the third lesson existing content (simulating regeneration)
    await Lesson.findByIdAndUpdate(thirdLessonId, {
      content: "Previous content",
      sources: [{ title: "Old source", url: "https://example.com/old" }],
      learningResources: [{ title: "Old resource", url: "https://example.com/old", description: "Old", type: "tutorial", requiresSignup: false }],
      generationStatus: "completed",
    });

    await lessonContentHandler({
      courseId,
      lessonId: thirdLessonId,
      feedback: "Make it simpler",
      userId: testUserId,
    });

    expect(mockGenerateLessonContent).toHaveBeenCalledWith(
      expect.objectContaining({
        feedback: "Make it simpler",
        previousContent: "Previous content",
      }),
      []
    );
    const updated = await Lesson.findById(thirdLessonId);
    expect(updated?.previousSources?.[0].title).toBe("Old source");
    expect(updated?.previousLearningResources?.[0].title).toBe("Old resource");
  });

  it("marks lesson failed and re-throws on error", async () => {
    mockGenerateLessonContent.mockRejectedValue(new Error("AI generation failed"));

    await expect(
      lessonContentHandler({
        courseId,
        lessonId: thirdLessonId,
        userId: testUserId,
      })
    ).rejects.toThrow("AI generation failed");

    const lesson = await Lesson.findById(thirdLessonId);
    expect(lesson!.generationStatus).toBe("failed");
  });

  it("throws Course not found for wrong owner", async () => {
    const otherId = new mongoose.Types.ObjectId().toString();

    await expect(
      lessonContentHandler({
        courseId,
        lessonId: thirdLessonId,
        userId: otherId,
      })
    ).rejects.toThrow("Course not found");
  });

  it("throws Lesson not found for invalid lesson", async () => {
    const fakeId = new mongoose.Types.ObjectId().toString();

    await expect(
      lessonContentHandler({
        courseId,
        lessonId: fakeId,
        userId: testUserId,
      })
    ).rejects.toThrow("Lesson not found");
  });

  it("throws Module not found when module is missing", async () => {
    // Create a lesson that belongs to a non-existent module
    const orphanLesson = await Lesson.create({
      title: "Orphan",
      module: new mongoose.Types.ObjectId(),
      contentType: "text",
      content: "",
      order: 0,
      generationStatus: "skeleton",
      isPublished: true,
    });

    await expect(
      lessonContentHandler({
        courseId,
        lessonId: orphanLesson._id.toString(),
        userId: testUserId,
      })
    ).rejects.toThrow("Module not found");
  });

  it("calls markModuleCompletedIfReady on success", async () => {
    await lessonContentHandler({
      courseId,
      lessonId: thirdLessonId,
      userId: testUserId,
    });

    expect(mockMarkModuleCompletedIfReady).toHaveBeenCalledWith(moduleId);
  });

  it("preserves completed lesson content, status, generationConfig and undo snapshot when regeneration fails", async () => {
    await Lesson.findByIdAndUpdate(thirdLessonId, {
      content: "Original saved content",
      keyTakeaways: ["Saved point"],
      previousContent: "Earlier undo version",
      generationStatus: "completed",
      generationConfig: { provider: "anthropic", model: "claude-original" },
    });

    mockGenerateLessonContent.mockRejectedValueOnce(new Error("Provider timeout"));

    await expect(
      lessonContentHandler({
        courseId,
        lessonId: thirdLessonId,
        feedback: "Expand section 2",
        userId: testUserId,
      })
    ).rejects.toThrow("Provider timeout");

    const lesson = await Lesson.findById(thirdLessonId);
    expect(lesson!.generationStatus).toBe("completed");
    expect(lesson!.content).toBe("Original saved content");
    expect(lesson!.keyTakeaways).toEqual(["Saved point"]);
    expect(lesson!.generationConfig).toEqual({
      provider: "anthropic",
      model: "claude-original",
    });
    expect(lesson!.previousContent).toBe("Earlier undo version");
    expect(mockRecalculateModuleStatus).not.toHaveBeenCalled();
  });

  it("recalculates module status when a never-completed lesson fails", async () => {
    mockGenerateLessonContent.mockRejectedValueOnce(new Error("AI outage"));

    await expect(
      lessonContentHandler({
        courseId,
        lessonId: thirdLessonId,
        userId: testUserId,
      })
    ).rejects.toThrow("AI outage");

    expect((await Lesson.findById(thirdLessonId))!.generationStatus).toBe("failed");
    expect(mockRecalculateModuleStatus).toHaveBeenCalledWith(moduleId);
  });

  it("recalculates module status when a lesson succeeds while other lessons remain incomplete", async () => {
    mockMarkModuleCompletedIfReady.mockResolvedValueOnce(false);

    await lessonContentHandler({
      courseId,
      lessonId: thirdLessonId,
      userId: testUserId,
    });

    expect(mockMarkModuleCompletedIfReady).toHaveBeenCalledWith(moduleId);
    expect(mockRecalculateModuleStatus).toHaveBeenCalledWith(moduleId);
  });

  it("refuses to claim a lesson whose resource refresh is in progress", async () => {
    await Lesson.findByIdAndUpdate(thirdLessonId, {
      resourceRefreshStartedAt: new Date(),
    });

    await expect(
      lessonContentHandler({
        courseId,
        lessonId: thirdLessonId,
        userId: testUserId,
      })
    ).rejects.toThrow("Lesson is already being generated");
    expect(mockGenerateLessonContent).not.toHaveBeenCalled();
  });

  it("preserves authored lesson content and undefined status when queued regeneration fails", async () => {
    await Lesson.updateOne(
      { _id: thirdLessonId },
      {
        $set: { content: "Authored lesson text" },
        $unset: { generationStatus: 1 },
      }
    );
    mockGenerateLessonContent.mockRejectedValueOnce(new Error("Provider error"));

    await expect(
      lessonContentHandler({
        courseId,
        lessonId: thirdLessonId,
        userId: testUserId,
      })
    ).rejects.toThrow("Provider error");

    const reloaded = await Lesson.findById(thirdLessonId);
    expect(reloaded?.content).toBe("Authored lesson text");
    expect(reloaded?.generationStatus).toBeUndefined();
    expect(mockRecalculateModuleStatus).not.toHaveBeenCalled();
  });
});
