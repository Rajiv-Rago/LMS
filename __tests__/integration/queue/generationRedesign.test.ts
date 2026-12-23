/**
 * Behavioural tests for job ownership, syllabus commit, module reservations,
 * the bulk "pending" rule and billing. Models, the status updater and the rate
 * limiter are real; only AI calls, the queue and notifications are faked.
 */
import mongoose from "mongoose";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import { createTestUser, createTestCourse, createTestModule } from "../../helpers/fixtures";
import { buildRequest } from "../../helpers/api";
import { Assignment, Course, Lesson, Module } from "@/lib/models";
import AIUsage from "@/lib/models/AIUsage";
import Job from "@/lib/models/Job";
import type { JobHandler } from "@/lib/queue/handlers";

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const mockGenerateSyllabus = jest.fn();
const mockGenerateLesson = jest.fn();
const mockEnqueue = jest.fn();

jest.mock("@/lib/queue", () => ({ enqueueJob: (...args: unknown[]) => mockEnqueue(...args) }));
jest.mock("@/lib/ai/services/syllabusGenerator", () => ({
  SyllabusGeneratorService: jest.fn(() => ({ generateSyllabus: mockGenerateSyllabus })),
}));
jest.mock("@/lib/ai/services/lessonContentGenerator", () => ({
  LessonContentGeneratorService: jest.fn(() => ({
    generateLessonContent: mockGenerateLesson,
    async *streamLessonContent() {
      yield { type: "complete", content: "Streamed body", keyTakeaways: [] };
    },
  })),
}));
jest.mock("@/lib/ai/services/learningResources", () => ({
  selectLearningResources: jest.fn().mockResolvedValue([]),
}));
jest.mock("@/lib/ai", () => ({ createAIProvider: jest.fn(() => ({})) }));
jest.mock("@/lib/ai/utils/providerResolver", () => ({
  resolveProvider: jest.fn(() => ({ provider: "openai", apiKey: "test-key", model: "gpt-4o" })),
}));
jest.mock("@/lib/ai/utils/userPreferences", () => ({
  getUserAIPreferences: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("@/lib/notifications", () => ({ sendNotification: jest.fn() }));
jest.mock("@/lib/logger", () => ({ captureException: jest.fn() }));

import { sendNotification } from "@/lib/notifications";
import { processClaimedJob, resetStaleJobs, STALE_THRESHOLD_MS } from "@/lib/queue/worker";
import { registerHandler, getHandler, handlersReady } from "@/lib/queue/handlers";
import { recalculateModuleStatus } from "@/lib/utils/moduleStatusUpdater";
import { POST as modulePOST } from "@/app/api/courses/ai/[courseId]/modules/[moduleId]/generate/route";
import { POST as generateAllPOST } from "@/app/api/courses/ai/[courseId]/generate-all/route";
import { POST as lessonPOST } from "@/app/api/courses/ai/[courseId]/lessons/[lessonId]/generate/route";
import { PATCH as syllabusPATCH } from "@/app/api/courses/ai/[courseId]/syllabus/route";
import { PATCH as lessonPATCH } from "@/app/api/courses/[id]/modules/[moduleId]/lessons/[lessonId]/route";
import { GET as moduleGET } from "@/app/api/courses/[id]/modules/[moduleId]/route";

let syllabusHandler: JobHandler;
let moduleHandler: JobHandler;

beforeAll(async () => {
  await connectTestDb();
  await handlersReady;
  syllabusHandler = getHandler("ai.generate-syllabus")!;
  moduleHandler = getHandler("ai.generate-module-content")!;
}, 30000);

beforeEach(() => {
  mockEnqueue.mockReset().mockResolvedValue("job-1");
  mockGenerateLesson.mockReset().mockResolvedValue({
    content: { content: "Generated body", keyTakeaways: ["Point"] },
    usage,
  });
  mockGenerateSyllabus.mockReset().mockResolvedValue({
    syllabus: {
      courseTitle: "Course",
      courseDescription: "Description",
      modules: [0, 1].map((m) => ({
        title: `Module ${m}`,
        description: "About",
        order: m,
        lessons: [0, 1].map((l) => ({
          title: `Lesson ${m}.${l}`,
          outline: "Outline",
          order: l,
          contentType: "text",
        })),
      })),
    },
    usage,
  });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await clearTestDb();
  (sendNotification as jest.Mock).mockClear();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const oid = () => new mongoose.Types.ObjectId().toString();

async function setup(moduleCount = 1) {
  const { user, token } = await createTestUser();
  const userId = user._id.toString();
  const { course } = await createTestCourse(userId, { owner: userId });
  course.syllabusStatus = "completed";
  await course.save();
  const modules = [];
  for (let i = 0; i < moduleCount; i++) {
    const { module: mod } = await createTestModule(course._id, { order: i, isPublished: true });
    mod.contentStatus = "skeleton";
    await mod.save();
    modules.push(mod);
  }
  return { userId, token, course, courseId: course._id.toString(), modules };
}

function addLesson(moduleId: unknown, fields: Record<string, unknown> = {}) {
  return Lesson.create({
    title: "Lesson",
    module: moduleId,
    contentType: "text",
    content: "",
    order: 0,
    generationStatus: "skeleton",
    isPublished: true,
    ...fields,
  });
}

async function expire(lessonId: unknown) {
  await Lesson.collection.updateOne(
    { _id: lessonId as mongoose.Types.ObjectId },
    { $set: { generationStatus: "generating", updatedAt: new Date(Date.now() - 600_000) } }
  );
}

async function creditsUsed(userId: string) {
  return (await AIUsage.findOne({ user: userId, category: "credits" }))?.count ?? 0;
}

function generateModule(token: string, courseId: string, moduleId: string) {
  return modulePOST(
    buildRequest("POST", "/api/generate", { token, body: {} }),
    { params: Promise.resolve({ courseId, moduleId }) }
  );
}

function generateAll(token: string, courseId: string) {
  return generateAllPOST(
    buildRequest("POST", "/api/generate-all", { token, body: {} }),
    { params: Promise.resolve({ courseId }) }
  );
}

describe("worker ownership", () => {
  async function claimedJob(type: string) {
    const old = new Date(Date.now() - STALE_THRESHOLD_MS - 60_000);
    return Job.create({
      type,
      data: {},
      userId: new mongoose.Types.ObjectId(),
      status: "processing",
      claimToken: "mine",
      startedAt: old,
      heartbeatAt: old,
    });
  }

  it("does not reclaim a long-running job whose heartbeat is live", async () => {
    let finish!: () => void;
    registerHandler("test.long", () => new Promise((resolve) => (finish = () => resolve({}))));
    const job = await claimedJob("test.long");

    const run = processClaimedJob(job._id.toString(), "mine", 20);
    await wait(150);
    await resetStaleJobs();
    expect((await Job.findById(job._id))!.status).toBe("processing");

    finish();
    await run;
    expect((await Job.findById(job._id))!.status).toBe("completed");
  });

  it("reclaims a job without a heartbeat by startedAt", async () => {
    const job = await claimedJob("test.legacy");
    await Job.collection.updateOne({ _id: job._id }, { $unset: { heartbeatAt: 1 } });
    await resetStaleJobs();
    expect((await Job.findById(job._id))!.status).toBe("pending");
  });

  it.each(["resolves", "rejects"])(
    "a worker that lost its claim cannot change the job when its handler %s",
    async (outcome) => {
      const job = await claimedJob("test.lost");
      registerHandler("test.lost", async () => {
        await Job.updateOne({ _id: job._id }, { $set: { claimToken: "theirs" } });
        if (outcome === "rejects") throw new Error("late failure");
        return {};
      });

      await processClaimedJob(job._id.toString(), "mine");

      const after = (await Job.findById(job._id))!;
      expect(after.status).toBe("processing");
      expect(after.claimToken).toBe("theirs");
      expect(after.attempts).toBe(0);
    }
  );
});

describe("syllabus commit point", () => {
  async function input(jobId = oid()) {
    const { user } = await createTestUser();
    return {
      topic: "Systems",
      targetLevel: "beginner",
      estimatedDuration: "4 weeks",
      userId: user._id.toString(),
      jobId,
    };
  }

  async function counts() {
    return {
      courses: await Course.countDocuments({}),
      modules: await Module.countDocuments({}),
      lessons: await Lesson.countDocuments({}),
      assignments: await Assignment.countDocuments({}),
    };
  }

  it("two overlapping attempts produce one complete course with all its children", async () => {
    const data = await input();
    const [first, second] = await Promise.all([syllabusHandler(data), syllabusHandler(data)]);

    expect(first.courseId).toBe(second.courseId);
    expect(await counts()).toEqual({ courses: 1, modules: 2, lessons: 4, assignments: 2 });
    const course = (await Course.findById(first.courseId as string))!;
    for (const mod of await Module.find({ _id: { $in: course.modules } })) {
      expect(mod.course.toString()).toBe(first.courseId);
      expect(await Lesson.countDocuments({ _id: { $in: mod.lessons } })).toBe(2);
    }
    expect(course.toJSON()).not.toHaveProperty("syllabusJobId");
  });

  it("leaves nothing behind when a sibling lesson write finishes late", async () => {
    const create = Lesson.create.bind(Lesson) as (doc: unknown) => Promise<unknown>;
    jest.spyOn(Lesson, "create").mockImplementation((async (doc: { title: string }) => {
      if (doc.title === "Lesson 0.0") throw new Error("write failed");
      if (doc.title === "Lesson 0.1") await wait(150);
      return create(doc);
    }) as never);

    await expect(syllabusHandler(await input())).rejects.toThrow("write failed");
    await wait(300);
    expect(await counts()).toEqual({ courses: 0, modules: 0, lessons: 0, assignments: 0 });
  });

  it("returns a course that is in the trash and never recreates it", async () => {
    const data = await input();
    const { courseId } = await syllabusHandler(data);
    await Course.updateOne({ _id: courseId as string }, { $set: { deletedAt: new Date() } });
    mockGenerateSyllabus.mockClear();

    expect((await syllabusHandler(data)).courseId).toBe(courseId);
    expect(mockGenerateSyllabus).not.toHaveBeenCalled();
    expect((await counts()).modules).toBe(2);
    expect(await Course.find({}, null, { includeSoftDeleted: true })).toHaveLength(1);
  });

  it("keeps the children when the course insert applies but reports an error", async () => {
    const create = Course.create.bind(Course) as (doc: unknown) => Promise<unknown>;
    jest.spyOn(Course, "create").mockImplementationOnce((async (doc: unknown) => {
      await create(doc);
      throw new Error("connection reset");
    }) as never);

    await syllabusHandler(await input());
    expect(await counts()).toEqual({ courses: 1, modules: 2, lessons: 4, assignments: 2 });
  });

  it("keeps the children when a timed-out course insert applies later", async () => {
    const create = Course.create.bind(Course) as (doc: unknown) => Promise<unknown>;
    let late: Promise<unknown> = Promise.resolve();
    jest.spyOn(Course, "create").mockImplementationOnce((async (doc: unknown) => {
      late = wait(200).then(() => create(doc));
      throw new Error("socket timeout");
    }) as never);

    await expect(syllabusHandler(await input())).rejects.toThrow("socket timeout");
    await late;
    expect(await counts()).toEqual({ courses: 1, modules: 2, lessons: 4, assignments: 2 });
  });
});

describe("module reservation", () => {
  it("survives a long queue wait and a retry, then is released", async () => {
    const { token, userId, courseId, modules } = await setup();
    const moduleId = modules[0]._id.toString();
    await addLesson(moduleId);

    expect((await generateModule(token, courseId, moduleId)).status).toBe(202);
    const { data } = mockEnqueue.mock.calls[0][0];

    const later = Date.now() + 20 * 60 * 1000;
    const now = jest.spyOn(Date, "now").mockReturnValue(later);
    await recalculateModuleStatus(moduleId);
    expect((await Module.findById(moduleId))!.contentStatus).toBe("generating");
    now.mockRestore();
    expect((await generateModule(token, courseId, moduleId)).status).toBe(409);

    jest.spyOn(Module, "updateOne").mockImplementationOnce((() => {
      throw new Error("database blip");
    }) as never);
    await expect(moduleHandler({ ...data, userId })).rejects.toThrow("database blip");
    expect((await Module.findById(moduleId))!.generationReservationId).toBe(data.reservationId);

    await moduleHandler({ ...data, userId });
    const mod = (await Module.findById(moduleId))!;
    expect(mod.generationReservationId).toBeUndefined();
    expect(mod.contentStatus).toBe("completed");
    expect(await creditsUsed(userId)).toBe(1);
  });

  it("does nothing when the reservation belongs to someone else", async () => {
    const { userId, courseId, modules } = await setup();
    await addLesson(modules[0]._id);
    await Module.updateOne(
      { _id: modules[0]._id },
      { $set: { generationReservationId: "other", generationReservationExpiresAt: new Date(Date.now() + 60_000) } }
    );

    await moduleHandler({ courseId, moduleId: modules[0]._id.toString(), userId, reservationId: "stale" });

    expect(mockGenerateLesson).not.toHaveBeenCalled();
    expect((await Module.findById(modules[0]._id))!.generationReservationId).toBe("other");
  });

  it("is released when a job fails permanently", async () => {
    const { userId, modules } = await setup();
    const moduleId = modules[0]._id.toString();
    await addLesson(moduleId);
    await Module.updateOne(
      { _id: moduleId },
      { $set: { generationReservationId: "res", generationReservationExpiresAt: new Date(Date.now() + 60_000) } }
    );
    const job = await Job.create({
      type: "ai.generate-module-content",
      data: { courseId: oid(), moduleId, reservationId: "res" },
      userId,
      status: "processing",
      claimToken: "mine",
      maxAttempts: 1,
    });
    await processClaimedJob(job._id.toString(), "mine");

    expect((await Job.findById(job._id))!.status).toBe("failed");
    expect((await Module.findById(moduleId))!.generationReservationId).toBeUndefined();
  });
});

describe("bulk generation rule", () => {
  it("leaves lessons with saved content byte-for-byte unchanged and does not charge for them", async () => {
    const { token, userId, courseId, modules } = await setup();
    const moduleId = modules[0]._id.toString();
    await addLesson(moduleId, { content: "Manual", generationStatus: undefined });
    await addLesson(moduleId, { content: "Edited skeleton" });
    await addLesson(moduleId, { content: "Edited after failure", generationStatus: "failed" });
    const expired = await addLesson(moduleId, { content: "Saved before the crash" });
    await expire(expired._id);
    await addLesson(moduleId, { title: "Pending" });
    const saved = () => Lesson.find({ title: "Lesson" }).sort({ _id: 1 }).lean();
    const before = await saved();

    expect((await generateModule(token, courseId, moduleId)).status).toBe(202);
    await moduleHandler({ ...mockEnqueue.mock.calls[0][0].data, userId });

    expect(await saved()).toEqual(before);
    expect(mockGenerateLesson).toHaveBeenCalledTimes(1);
    expect(await creditsUsed(userId)).toBe(1);
  });

  it("shows an expired generation with saved content as completed in module views", async () => {
    const { token, courseId, modules } = await setup();
    const lesson = await addLesson(modules[0]._id, { content: "Saved" });
    await expire(lesson._id);
    await Module.updateOne({ _id: modules[0]._id }, { $set: { lessons: [lesson._id] } });

    const res = await moduleGET(buildRequest("GET", "/api/module", { token }), {
      params: Promise.resolve({ id: courseId, moduleId: modules[0]._id.toString() }),
    });
    const body = await res.json();
    expect(body.module.lessons[0].generationStatus).toBe("completed");
    expect(await recalculateModuleStatus(modules[0]._id.toString())).toBe("completed");
  });

  it("counts each lesson whose attempt failed, including one previously completed", async () => {
    const { userId, courseId, modules } = await setup();
    const moduleId = modules[0]._id.toString();
    await addLesson(moduleId, { order: 0 });
    await addLesson(moduleId, { order: 1, generationStatus: "completed" });
    await addLesson(moduleId, { order: 2 });
    mockGenerateLesson
      .mockRejectedValueOnce(new Error("one"))
      .mockRejectedValueOnce(new Error("two"));

    const result = await moduleHandler({ courseId, moduleId, userId });

    expect(result.failedLessons).toBe(2);
    expect(sendNotification).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining("2 failed lessons") })
    );
  });
});

describe("single and bulk generation together", () => {
  const generateLesson = async (token: string, courseId: string, lessonId: string) => {
    const res = await lessonPOST(
      buildRequest("POST", "/api/generate-lesson", { token, body: {} }),
      { params: Promise.resolve({ courseId, lessonId }) }
    );
    await res.text();
    return res.status;
  };

  it("refuses a single request for an empty lesson that bulk will generate", async () => {
    const { userId, token, courseId, modules } = await setup();
    const lesson = await addLesson(modules[0]._id);
    const finished = await addLesson(modules[0]._id, {
      order: 1,
      content: "Done",
      generationStatus: "completed",
    });

    expect((await generateModule(token, courseId, modules[0]._id.toString())).status).toBe(202);
    expect(await creditsUsed(userId)).toBe(1);
    expect(await generateLesson(token, courseId, lesson._id.toString())).toBe(409);
    expect(await creditsUsed(userId)).toBe(1);
    expect((await Lesson.findById(lesson._id))!.generationStatus).toBe(lesson.generationStatus);

    // Replacing a finished lesson is not part of the bulk request
    expect(await generateLesson(token, courseId, finished._id.toString())).toBe(200);
    expect(await creditsUsed(userId)).toBe(2);
  });

  it("releases its claim when bulk reserves the module after the first check", async () => {
    const { userId, token, courseId, modules } = await setup();
    const lesson = await addLesson(modules[0]._id);
    const exists = jest
      .spyOn(Module, "exists")
      .mockImplementationOnce((async () => null) as never);
    await Module.updateOne(
      { _id: modules[0]._id },
      {
        $set: {
          generationReservationId: "bulk",
          generationReservationExpiresAt: new Date(Date.now() + 60_000),
        },
      }
    );

    try {
      expect(await generateLesson(token, courseId, lesson._id.toString())).toBe(409);
      expect(exists).toHaveBeenCalledTimes(2);
    } finally {
      exists.mockRestore();
    }
    expect(await creditsUsed(userId)).toBe(0);
    expect((await Lesson.findById(lesson._id))!.generationStatus).not.toBe("generating");
  });

  it("does not charge bulk for a lesson already being generated", async () => {
    const { userId, token, courseId, modules } = await setup();
    await addLesson(modules[0]._id, { generationStatus: "generating" });
    await addLesson(modules[0]._id, { order: 1 });

    expect((await generateAll(token, courseId)).status).toBe(202);
    expect(await creditsUsed(userId)).toBe(1);
  });
});

it("keeps hand-written content when the syllabus outline changes", async () => {
  const { token, courseId, modules } = await setup();
  const moduleId = modules[0]._id.toString();
  const lesson = await addLesson(modules[0]._id, { lessonOutline: "Old" });
  const lessonId = lesson._id.toString();

  const edited = await lessonPATCH(
    buildRequest("PATCH", "/api/lesson", { token, body: { content: "Written by hand" } }),
    { params: Promise.resolve({ id: courseId, moduleId, lessonId }) }
  );
  expect(edited.status).toBe(200);
  const res = await syllabusPATCH(
    buildRequest("PATCH", "/api/syllabus", {
      token,
      body: {
        modules: [
          {
            _id: moduleId,
            title: "Module",
            order: 0,
            lessons: [{ _id: lessonId, title: "Lesson", lessonOutline: "New", order: 0 }],
          },
        ],
      },
    }),
    { params: Promise.resolve({ courseId }) }
  );
  expect(res.status).toBe(200);
  expect(await Lesson.findById(lessonId)).toMatchObject({
    lessonOutline: "New",
    content: "Written by hand",
    generationStatus: "completed",
  });
});

describe("generate-all billing on failure", () => {
  const boom = () => {
    throw new Error("boom");
  };
  /** Fails the n-th call that matches, passing every other call through. */
  function failOn<T extends object>(target: T, method: keyof T, n: number, match: (arg: never) => boolean = () => true) {
    const original = (target[method] as unknown as (...a: unknown[]) => unknown).bind(target);
    let seen = 0;
    jest.spyOn(target, method as never).mockImplementation(((...args: unknown[]) => {
      if (match(args[0] as never) && ++seen === n) return boom();
      return original(...args);
    }) as never);
  }
  const isReservationCount = (f: { module?: unknown; $and?: unknown }) =>
    f.module instanceof mongoose.Types.ObjectId && !!f.$and;

  it.each<[string, () => void, number]>([
    ["reserving the second module", () => failOn(Module, "findOneAndUpdate", 2), 0],
    ["counting the second module", () => failOn(Lesson, "countDocuments", 2, isReservationCount as never), 0],
    ["the rate limit check", () => failOn(AIUsage, "findOneAndUpdate", 1), 0],
    ["the first enqueue", () => void mockEnqueue.mockRejectedValueOnce(new Error("boom")), 0],
    ["the second enqueue", () => void mockEnqueue.mockResolvedValueOnce("job-1").mockRejectedValueOnce(new Error("boom")), 1],
  ])("holds only queued work after an exception while %s", async (_step, arrange, queued) => {
    const { token, userId, courseId, modules } = await setup(2);
    for (const mod of modules) await addLesson(mod._id);
    arrange();

    const res = await generateAll(token, courseId);

    expect(res.status).toBe(queued ? 202 : 500);
    expect(await creditsUsed(userId)).toBe(queued);
    expect(await Module.countDocuments({ generationReservationId: { $ne: null } })).toBe(queued);
  });

  it("charges nothing when syncing stale modules fails", async () => {
    const { token, userId, courseId, modules } = await setup(2);
    await addLesson(modules[0]._id, { content: "Done", generationStatus: "completed" });
    await addLesson(modules[1]._id);
    failOn(Module, "updateOne", 1);

    expect((await generateAll(token, courseId)).status).toBe(500);
    expect(await creditsUsed(userId)).toBe(0);
    expect(await Module.countDocuments({ generationReservationId: { $ne: null } })).toBe(0);
  });
});
