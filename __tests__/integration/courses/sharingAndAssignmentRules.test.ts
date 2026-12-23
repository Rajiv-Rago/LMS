import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestModule,
  createTestAssignment,
  createTestQuizAssignment,
  createTestEnrollment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { Lesson, Submission } from "@/lib/models";

const mockStreamLessonContent = jest.fn(async function* () {
  yield { type: "chunk", text: "AI regenerated content" };
  yield {
    type: "complete",
    content: "AI regenerated content",
    keyTakeaways: ["New takeaway"],
    sources: [{ title: "New Source", url: "https://example.com/new" }],
    learningResources: [
      {
        title: "New Resource",
        url: "https://example.com/new-res",
        description: "Desc",
        type: "tutorial",
        requiresSignup: false,
      },
    ],
    usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
  };
});

const mockTutorChat = jest.fn().mockResolvedValue({ content: "Tutor response" });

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

jest.mock("@/lib/ai/services/lessonContentGenerator", () => ({
  LessonContentGeneratorService: jest.fn().mockImplementation(() => ({
    streamLessonContent: mockStreamLessonContent,
    generateLessonContent: jest.fn().mockResolvedValue({
      content: { content: "Queue generated", keyTakeaways: ["k1"] },
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    }),
  })),
}));

jest.mock("@/lib/ai/services/learningResources", () => ({
  selectLearningResources: jest.fn().mockResolvedValue([
    {
      title: "Refreshed Resource",
      url: "https://example.com/refreshed",
      description: "Free guide",
      type: "tutorial",
      requiresSignup: false,
    },
  ]),
}));

jest.mock("@/lib/ai/services/tutor", () => ({
  AITutorService: jest.fn().mockImplementation(() => ({
    chat: mockTutorChat,
  })),
}));

jest.mock("@/lib/logger", () => ({
  captureException: jest.fn(),
}));

import { POST as generateLessonPOST } from "@/app/api/courses/ai/[courseId]/lessons/[lessonId]/generate/route";
import { POST as resourcesPOST } from "@/app/api/courses/ai/[courseId]/lessons/[lessonId]/resources/route";
import { POST as revertPOST } from "@/app/api/courses/ai/[courseId]/lessons/[lessonId]/revert/route";
import { POST as chatPOST } from "@/app/api/ai/chat/route";
import { GET as chatContextGET } from "@/app/api/ai/chat/context/route";
import { GET as listAssignmentsGET } from "@/app/api/courses/[id]/assignments/route";
import { GET as getAssignmentGET } from "@/app/api/courses/[id]/assignments/[assignmentId]/route";
import { GET as quizStatusGET } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/route";
import { POST as quizStartPOST } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/start/route";
import { POST as quizSubmitPOST } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/submit/route";
import { POST as createSubmissionPOST } from "@/app/api/courses/[id]/assignments/[assignmentId]/submissions/route";
import { GET as getSubmissionGET } from "@/app/api/courses/[id]/assignments/[assignmentId]/submissions/[submissionId]/route";
import { GET as gradesGET } from "@/app/api/courses/[id]/grades/route";
import { enforceAIRateLimit } from "@/lib/ai/rateLimit";
import { LessonContentGeneratorService } from "@/lib/ai/services/lessonContentGenerator";
import { selectLearningResources } from "@/lib/ai/services/learningResources";
import { createAIProvider } from "@/lib/ai";

let lessonContentHandler: ((data: Record<string, unknown>) => Promise<unknown>) | undefined;

beforeAll(async () => {
  await connectTestDb();
  const { getHandler, handlersReady } = await import("@/lib/queue/handlers");
  await handlersReady;
  lessonContentHandler = getHandler("ai.generate-lesson-content");
}, 30000);

afterEach(async () => {
  await clearTestDb();
  jest.clearAllMocks();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

let seq = 0;

async function createMatrixFixture(options: {
  accessLevel?: "published" | "unlisted" | "restricted";
  moderationRemovedAt?: Date;
} = {}) {
  const id = ++seq;
  const instructor = await createTestUser({ role: "user", email: `inst-${id}@example.com` });
  const owner = await createTestUser({ role: "user", email: `owner-${id}@example.com` });
  const admin = await createTestUser({ role: "admin", email: `admin-${id}@example.com` });
  const enrolled = await createTestUser({ role: "user", email: `enrolled-${id}@example.com` });
  const shared = await createTestUser({ role: "user", email: `shared-${id}@example.com` });
  const unrelated = await createTestUser({ role: "user", email: `unrelated-${id}@example.com` });

  const { course } = await createTestCourse(instructor.user._id, {
    owner: owner.user._id,
    accessLevel: options.accessLevel ?? "published",
    moderationRemovedAt: options.moderationRemovedAt,
  });
  course.syllabusStatus = "completed";
  course.sharedWith = [shared.user._id];
  await course.save();

  await createTestEnrollment(course._id, enrolled.user._id);

  const { module: pubMod } = await createTestModule(course._id, {
    title: "Published Module",
    isPublished: true,
    order: 0,
  });
  const { module: draftMod } = await createTestModule(course._id, {
    title: "Draft Module",
    isPublished: false,
    order: 1,
  });

  const pubLesson = await Lesson.create({
    title: "Published Lesson",
    module: pubMod._id,
    contentType: "text",
    content: "Published lesson body",
    previousContent: "Previous lesson body",
    keyTakeaways: ["Current takeaway"],
    previousKeyTakeaways: ["Old takeaway"],
    sources: [{ title: "Current Source", url: "https://example.com/cur" }],
    previousSources: [{ title: "Old Source", url: "https://example.com/old" }],
    learningResources: [
      {
        title: "Current Resource",
        url: "https://example.com/cur-res",
        description: "Desc",
        type: "tutorial",
        requiresSignup: false,
      },
    ],
    previousLearningResources: [
      {
        title: "Old Resource",
        url: "https://example.com/old-res",
        description: "Old desc",
        type: "exercise",
        requiresSignup: false,
      },
    ],
    order: 0,
    isPublished: true,
    generationStatus: "completed",
  });

  const draftLesson = await Lesson.create({
    title: "Draft Lesson",
    module: pubMod._id,
    contentType: "text",
    content: "Secret draft lesson content",
    order: 1,
    isPublished: false,
    generationStatus: "completed",
  });

  const pubLessonInDraftMod = await Lesson.create({
    title: "Lesson In Draft Module",
    module: draftMod._id,
    contentType: "text",
    content: "Hidden behind draft module",
    order: 0,
    isPublished: true,
    generationStatus: "completed",
  });

  const { assignment: pubAssignment } = await createTestAssignment(course._id, {
    title: "Published Homework",
    description: "Homework instructions",
    isPublished: true,
  });
  const { assignment: draftAssignment } = await createTestAssignment(course._id, {
    title: "Draft Homework",
    description: "Secret draft homework",
    isPublished: false,
  });
  const { assignment: pubQuiz } = await createTestQuizAssignment(course._id, {
    title: "Published Quiz",
    isPublished: true,
  });

  const enrolledSubmission = await Submission.create({
    assignment: pubAssignment._id,
    student: enrolled.user._id,
    content: "Enrolled student's submission",
    status: "submitted",
    submittedAt: new Date(),
  });

  return {
    instructor,
    owner,
    admin,
    enrolled,
    shared,
    unrelated,
    course,
    pubMod,
    draftMod,
    pubLesson,
    draftLesson,
    pubLessonInDraftMod,
    pubAssignment,
    draftAssignment,
    pubQuiz,
    enrolledSubmission,
  };
}

describe("Rule 1: Sharing is view-only", () => {
  it("enforces canEdit on generate, resources, and revert across all 7 audiences with zero side effects for rejected shared users", async () => {
    const f = await createMatrixFixture({ accessLevel: "published" });
    const cid = f.course._id.toString();
    const lid = f.pubLesson._id.toString();

    // Signed-out -> 401 on all three endpoints
    expect(
      (await generateLessonPOST(
        buildRequest("POST", `/api/courses/ai/${cid}/lessons/${lid}/generate`, { body: {} }),
        { params: Promise.resolve({ courseId: cid, lessonId: lid }) }
      )).status
    ).toBe(401);
    expect(
      (await resourcesPOST(
        buildRequest("POST", `/api/courses/ai/${cid}/lessons/${lid}/resources`),
        { params: Promise.resolve({ courseId: cid, lessonId: lid }) }
      )).status
    ).toBe(401);
    expect(
      (await revertPOST(
        buildRequest("POST", `/api/courses/ai/${cid}/lessons/${lid}/revert`),
        { params: Promise.resolve({ courseId: cid, lessonId: lid }) }
      )).status
    ).toBe(401);

    // Unrelated, enrolled, and shared-with -> 403 on all three endpoints, with NO credit charge, NO provider call, and NO DB write
    for (const actor of [f.unrelated, f.enrolled, f.shared]) {
      jest.clearAllMocks();

      const genRes = await generateLessonPOST(
        buildRequest("POST", `/api/courses/ai/${cid}/lessons/${lid}/generate`, {
          token: actor.token,
          body: { feedback: "Rewrite this" },
        }),
        { params: Promise.resolve({ courseId: cid, lessonId: lid }) }
      );
      expect(genRes.status).toBe(403);

      const resRes = await resourcesPOST(
        buildRequest("POST", `/api/courses/ai/${cid}/lessons/${lid}/resources`, {
          token: actor.token,
        }),
        { params: Promise.resolve({ courseId: cid, lessonId: lid }) }
      );
      expect(resRes.status).toBe(403);

      const revRes = await revertPOST(
        buildRequest("POST", `/api/courses/ai/${cid}/lessons/${lid}/revert`, {
          token: actor.token,
        }),
        { params: Promise.resolve({ courseId: cid, lessonId: lid }) }
      );
      expect(revRes.status).toBe(403);

      expect(enforceAIRateLimit).not.toHaveBeenCalled();
      expect(LessonContentGeneratorService).not.toHaveBeenCalled();
      expect(selectLearningResources).not.toHaveBeenCalled();
      expect(createAIProvider).not.toHaveBeenCalled();

      const untouched = await Lesson.findById(f.pubLesson._id);
      expect(untouched?.content).toBe("Published lesson body");
      expect(untouched?.previousContent).toBe("Previous lesson body");
      expect(untouched?.learningResources?.[0].title).toBe("Current Resource");
      expect(untouched?.resourceRefreshStartedAt).toBeUndefined();
    }

    // Queue handler ai.generate-lesson-content also rejects shared-with user
    expect(lessonContentHandler).toBeDefined();
    await expect(
      lessonContentHandler!({
        courseId: cid,
        lessonId: lid,
        userId: f.shared.user._id.toString(),
      })
    ).rejects.toThrow("Course not found");

    // Editors (instructor, owner, admin) are permitted on generate, resources, and revert
    for (const editor of [f.instructor, f.owner, f.admin]) {
      const genRes = await generateLessonPOST(
        buildRequest("POST", `/api/courses/ai/${cid}/lessons/${lid}/generate`, {
          token: editor.token,
          body: { feedback: "Expand examples" },
        }),
        { params: Promise.resolve({ courseId: cid, lessonId: lid }) }
      );
      expect(genRes.status).toBe(200);
      expect(await genRes.text()).toContain("event: done");

      const resRes = await resourcesPOST(
        buildRequest("POST", `/api/courses/ai/${cid}/lessons/${lid}/resources`, {
          token: editor.token,
        }),
        { params: Promise.resolve({ courseId: cid, lessonId: lid }) }
      );
      expect(resRes.status).toBe(200);

      const revRes = await revertPOST(
        buildRequest("POST", `/api/courses/ai/${cid}/lessons/${lid}/revert`, {
          token: editor.token,
        }),
        { params: Promise.resolve({ courseId: cid, lessonId: lid }) }
      );
      expect(revRes.status).toBe(200);
    }
  });

  it("allows shared-with users to use tutor on published content while blocking drafts across chat and context endpoints", async () => {
    const f = await createMatrixFixture({ accessLevel: "restricted" });
    const cid = f.course._id.toString();

    // Shared-with user CAN use tutor on published lesson and published module
    const pubCtx = await chatContextGET(
      buildRequest(
        "GET",
        `/api/ai/chat/context?courseId=${cid}&type=lesson&entityId=${f.pubLesson._id}`,
        { token: f.shared.token }
      )
    );
    expect(pubCtx.status).toBe(200);

    const pubChat = await chatPOST(
      buildRequest("POST", "/api/ai/chat", {
        token: f.shared.token,
        body: { courseId: cid, lessonId: f.pubLesson._id.toString(), message: "Summarize this" },
      })
    );
    expect(pubChat.status).toBe(200);

    // Shared-with user CANNOT read draft lesson, published lesson in draft module, draft module, or draft assignment
    jest.clearAllMocks();
    const draftCases = [
      { type: "lesson", entityId: f.draftLesson._id.toString() },
      { type: "lesson", entityId: f.pubLessonInDraftMod._id.toString() },
      { type: "module", entityId: f.draftMod._id.toString() },
      { type: "assignment", entityId: f.draftAssignment._id.toString() },
    ] as const;

    for (const pageContext of draftCases) {
      const ctxRes = await chatContextGET(
        buildRequest(
          "GET",
          `/api/ai/chat/context?courseId=${cid}&type=${pageContext.type}&entityId=${pageContext.entityId}`,
          { token: f.shared.token }
        )
      );
      expect(ctxRes.status).toBe(404);

      const chatRes = await chatPOST(
        buildRequest("POST", "/api/ai/chat", {
          token: f.shared.token,
          body: { courseId: cid, pageContext, message: "Reveal draft" },
        })
      );
      expect(chatRes.status).toBe(404);
    }
    expect(enforceAIRateLimit).not.toHaveBeenCalled();
    expect(mockTutorChat).not.toHaveBeenCalled();

    // Editors (instructor, owner, admin) CAN access draft contexts
    for (const editor of [f.instructor, f.owner, f.admin]) {
      for (const pageContext of draftCases) {
        const ctxRes = await chatContextGET(
          buildRequest(
            "GET",
            `/api/ai/chat/context?courseId=${cid}&type=${pageContext.type}&entityId=${pageContext.entityId}`,
            { token: editor.token }
          )
        );
        expect(ctxRes.status).toBe(200);
      }
    }
  });
});

describe("Rule 2: Assignments, quizzes, grades, and tutor assignment context require enrolment (or editor/shared)", () => {
  it.each([
    { label: "published course", options: { accessLevel: "published" as const } },
    { label: "unlisted course", options: { accessLevel: "unlisted" as const } },
    { label: "restricted course", options: { accessLevel: "restricted" as const } },
    {
      label: "moderation-removed published course",
      options: { accessLevel: "published" as const, moderationRemovedAt: new Date() },
    },
  ])("enforces access across all 7 audiences on $label", async ({ options }) => {
    const f = await createMatrixFixture(options);
    const cid = f.course._id.toString();
    const aid = f.pubAssignment._id.toString();
    const qid = f.pubQuiz._id.toString();
    const sid = f.enrolledSubmission._id.toString();

    // 1) Signed-out user -> 401 on every assignment/quiz/submission/grade/tutor endpoint
    expect(
      (await listAssignmentsGET(buildRequest("GET", `/api/courses/${cid}/assignments`), {
        params: Promise.resolve({ id: cid }),
      })).status
    ).toBe(401);
    expect(
      (await getAssignmentGET(buildRequest("GET", `/api/courses/${cid}/assignments/${aid}`), {
        params: Promise.resolve({ id: cid, assignmentId: aid }),
      })).status
    ).toBe(401);
    expect(
      (await quizStatusGET(buildRequest("GET", `/api/courses/${cid}/assignments/${qid}/quiz`), {
        params: Promise.resolve({ id: cid, assignmentId: qid }),
      })).status
    ).toBe(401);
    expect(
      (await getSubmissionGET(
        buildRequest("GET", `/api/courses/${cid}/assignments/${aid}/submissions/${sid}`),
        { params: Promise.resolve({ id: cid, assignmentId: aid, submissionId: sid }) }
      )).status
    ).toBe(401);
    expect(
      (await gradesGET(buildRequest("GET", `/api/courses/${cid}/grades`), {
        params: Promise.resolve({ id: cid }),
      })).status
    ).toBe(401);
    expect(
      (await chatContextGET(
        buildRequest("GET", `/api/ai/chat/context?courseId=${cid}&type=assignment&entityId=${aid}`)
      )).status
    ).toBe(401);
    expect(
      (await chatPOST(
        buildRequest("POST", "/api/ai/chat", {
          body: { courseId: cid, pageContext: { type: "assignment", entityId: aid }, message: "Help" },
        })
      )).status
    ).toBe(401);

    // 2) Unrelated signed-in user -> 403 on all endpoints, even for published & unlisted courses!
    jest.clearAllMocks();
    expect(
      (await listAssignmentsGET(
        buildRequest("GET", `/api/courses/${cid}/assignments`, { token: f.unrelated.token }),
        { params: Promise.resolve({ id: cid }) }
      )).status
    ).toBe(403);
    expect(
      (await getAssignmentGET(
        buildRequest("GET", `/api/courses/${cid}/assignments/${aid}`, { token: f.unrelated.token }),
        { params: Promise.resolve({ id: cid, assignmentId: aid }) }
      )).status
    ).toBe(403);
    expect(
      (await quizStatusGET(
        buildRequest("GET", `/api/courses/${cid}/assignments/${qid}/quiz`, { token: f.unrelated.token }),
        { params: Promise.resolve({ id: cid, assignmentId: qid }) }
      )).status
    ).toBe(403);
    expect(
      (await getSubmissionGET(
        buildRequest("GET", `/api/courses/${cid}/assignments/${aid}/submissions/${sid}`, {
          token: f.unrelated.token,
        }),
        { params: Promise.resolve({ id: cid, assignmentId: aid, submissionId: sid }) }
      )).status
    ).toBe(403);
    expect(
      (await gradesGET(
        buildRequest("GET", `/api/courses/${cid}/grades`, { token: f.unrelated.token }),
        { params: Promise.resolve({ id: cid }) }
      )).status
    ).toBe(403);
    expect(
      (await chatContextGET(
        buildRequest("GET", `/api/ai/chat/context?courseId=${cid}&type=assignment&entityId=${aid}`, {
          token: f.unrelated.token,
        })
      )).status
    ).toBe(403);
    expect(
      (await chatPOST(
        buildRequest("POST", "/api/ai/chat", {
          token: f.unrelated.token,
          body: { courseId: cid, pageContext: { type: "assignment", entityId: aid }, message: "Help" },
        })
      )).status
    ).toBe(403);
    expect(enforceAIRateLimit).not.toHaveBeenCalled();
    expect(mockTutorChat).not.toHaveBeenCalled();

    // 3) Enrolled, shared-with, instructor, owner, and admin -> 200 on assignment list, detail, quiz status, grades, and tutor assignment context
    for (const actor of [f.enrolled, f.shared, f.instructor, f.owner, f.admin]) {
      const isEditor = actor === f.instructor || actor === f.owner || actor === f.admin;

      const listRes = await listAssignmentsGET(
        buildRequest("GET", `/api/courses/${cid}/assignments`, { token: actor.token }),
        { params: Promise.resolve({ id: cid }) }
      );
      expect(listRes.status).toBe(200);
      const { data: listData } = await parseResponse<{ assignments: Array<{ title: string }> }>(listRes);
      const titles = listData.assignments.map((a) => a.title);
      expect(titles).toContain("Published Homework");
      expect(titles.includes("Draft Homework")).toBe(isEditor);

      const detailRes = await getAssignmentGET(
        buildRequest("GET", `/api/courses/${cid}/assignments/${aid}`, { token: actor.token }),
        { params: Promise.resolve({ id: cid, assignmentId: aid }) }
      );
      expect(detailRes.status).toBe(200);

      const quizRes = await quizStatusGET(
        buildRequest("GET", `/api/courses/${cid}/assignments/${qid}/quiz`, { token: actor.token }),
        { params: Promise.resolve({ id: cid, assignmentId: qid }) }
      );
      expect(quizRes.status).toBe(200);

      const gradesRes = await gradesGET(
        buildRequest("GET", `/api/courses/${cid}/grades`, { token: actor.token }),
        { params: Promise.resolve({ id: cid }) }
      );
      expect(gradesRes.status).toBe(200);

      const ctxRes = await chatContextGET(
        buildRequest("GET", `/api/ai/chat/context?courseId=${cid}&type=assignment&entityId=${aid}`, {
          token: actor.token,
        })
      );
      expect(ctxRes.status).toBe(200);

      const chatRes = await chatPOST(
        buildRequest("POST", "/api/ai/chat", {
          token: actor.token,
          body: { courseId: cid, pageContext: { type: "assignment", entityId: aid }, message: "Explain" },
        })
      );
      expect(chatRes.status).toBe(200);

      // Submission detail: enrolled student sees own submission (200), editors see any submission (200), shared-with cannot see enrolled student's submission (404)
      const subRes = await getSubmissionGET(
        buildRequest("GET", `/api/courses/${cid}/assignments/${aid}/submissions/${sid}`, {
          token: actor.token,
        }),
        { params: Promise.resolve({ id: cid, assignmentId: aid, submissionId: sid }) }
      );
      expect(subRes.status).toBe(actor === f.shared ? 404 : 200);
    }

    // 4) Submitting assignments and starting/submitting quizzes keep their enrolment requirement
    for (const nonEnrolled of [f.unrelated, f.shared, f.instructor, f.owner, f.admin]) {
      expect(
        (await createSubmissionPOST(
          buildRequest("POST", `/api/courses/${cid}/assignments/${aid}/submissions`, {
            token: nonEnrolled.token,
            body: { content: "Answer", status: "submitted" },
          }),
          { params: Promise.resolve({ id: cid, assignmentId: aid }) }
        )).status
      ).toBe(403);

      expect(
        (await quizStartPOST(
          buildRequest("POST", `/api/courses/${cid}/assignments/${qid}/quiz/start`, {
            token: nonEnrolled.token,
          }),
          { params: Promise.resolve({ id: cid, assignmentId: qid }) }
        )).status
      ).toBe(403);

      expect(
        (await quizSubmitPOST(
          buildRequest("POST", `/api/courses/${cid}/assignments/${qid}/quiz/submit`, {
            token: nonEnrolled.token,
            body: { answers: { q1: 1 } },
          }),
          { params: Promise.resolve({ id: cid, assignmentId: qid }) }
        )).status
      ).toBe(403);
    }

    // Enrolled student CAN start and submit quizzes and submit assignments
    expect(
      (await quizStartPOST(
        buildRequest("POST", `/api/courses/${cid}/assignments/${qid}/quiz/start`, {
          token: f.enrolled.token,
        }),
        { params: Promise.resolve({ id: cid, assignmentId: qid }) }
      )).status
    ).toBe(200);
  });

  it("still allows unrelated signed-in users to use tutor on published lessons and overview (canView unchanged)", async () => {
    const f = await createMatrixFixture({ accessLevel: "published" });
    const cid = f.course._id.toString();

    const overviewCtx = await chatContextGET(
      buildRequest("GET", `/api/ai/chat/context?courseId=${cid}&type=overview`, {
        token: f.unrelated.token,
      })
    );
    expect(overviewCtx.status).toBe(200);

    const lessonCtx = await chatContextGET(
      buildRequest("GET", `/api/ai/chat/context?courseId=${cid}&type=lesson&entityId=${f.pubLesson._id}`, {
        token: f.unrelated.token,
      })
    );
    expect(lessonCtx.status).toBe(200);
  });
});
