import mongoose from "mongoose";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestModule,
  createTestEnrollment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { AIGeneratedContent, Course, Enrollment, Lesson } from "@/lib/models";

const mockGenerateSummary = jest.fn().mockResolvedValue({
  type: "summary",
  title: "Generated Summary",
  content: "Summary body",
});

jest.mock("@/lib/ai", () => ({
  createAIProvider: jest.fn().mockReturnValue({}),
  resolveProvider: jest.fn().mockReturnValue({
    provider: "openai",
    apiKey: "test-key",
    model: "gpt-4o-mini",
  }),
}));

jest.mock("@/lib/ai/services/generator", () => ({
  AIContentGenerator: jest.fn().mockImplementation(() => ({
    generateSummary: mockGenerateSummary,
    generateQuiz: jest.fn(),
    generatePracticeProblems: jest.fn(),
    generateFlashcards: jest.fn(),
  })),
}));

jest.mock("@/lib/ai/utils/userPreferences", () => ({
  getUserAIPreferences: jest.fn().mockResolvedValue(null),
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

jest.mock("@/lib/logger", () => ({
  captureException: jest.fn(),
}));

import { GET as listGenerated, POST as postGenerate } from "@/app/api/ai/generate/route";
import { GET as getGeneratedById } from "@/app/api/ai/generate/[contentId]/route";
import { createAIProvider, resolveProvider } from "@/lib/ai";
import { enforceAIRateLimit } from "@/lib/ai/rateLimit";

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

async function setupCourseContentFixture() {
  const { user: editor, token: editorToken } = await createTestUser();
  const { user: student, token: studentToken } = await createTestUser();
  const { user: sharedUser, token: sharedToken } = await createTestUser();
  const { user: admin, token: adminToken } = await createTestUser({ role: "admin" });
  const { user: lostUser, token: lostToken } = await createTestUser();

  const { course } = await createTestCourse(editor._id.toString(), {
    owner: editor._id,
    accessLevel: "restricted",
    title: "Primary Course",
  });
  await Course.findByIdAndUpdate(course._id, {
    $push: { sharedWith: sharedUser._id },
  });
  await createTestEnrollment(course._id, student._id);
  const { enrollment: lostEnrollment } = await createTestEnrollment(course._id, lostUser._id);
  await Enrollment.deleteOne({ _id: lostEnrollment._id });

  const { module: pubModule } = await createTestModule(course._id, {
    title: "Published Module",
    isPublished: true,
  });
  const { module: draftModule } = await createTestModule(course._id, {
    title: "Unpublished Module",
    isPublished: false,
  });

  const pubLessonInPubMod = await Lesson.create({
    title: "Pub Lesson in Pub Mod",
    module: pubModule._id,
    content: "Visible",
    isPublished: true,
  });
  const draftLessonInPubMod = await Lesson.create({
    title: "Draft Lesson in Pub Mod",
    module: pubModule._id,
    content: "Hidden lesson",
    isPublished: false,
  });
  const pubLessonInDraftMod = await Lesson.create({
    title: "Pub Lesson in Draft Mod",
    module: draftModule._id,
    content: "Hidden module",
    isPublished: true,
  });

  const courseLevelApproved = await AIGeneratedContent.create({
    course: course._id,
    generatedBy: editor._id,
    contentType: "summary",
    title: "Course Approved",
    content: "Course approved body",
    provider: "openai",
    approvalStatus: "approved",
  });
  const courseLevelPending = await AIGeneratedContent.create({
    course: course._id,
    generatedBy: editor._id,
    contentType: "summary",
    title: "Course Pending",
    content: "Course pending body",
    provider: "openai",
    approvalStatus: "pending",
  });
  const courseLevelRejected = await AIGeneratedContent.create({
    course: course._id,
    generatedBy: editor._id,
    contentType: "summary",
    title: "Course Rejected",
    content: "Course rejected body",
    provider: "openai",
    approvalStatus: "rejected",
  });
  const pubLessonApproved = await AIGeneratedContent.create({
    course: course._id,
    lesson: pubLessonInPubMod._id,
    generatedBy: editor._id,
    contentType: "summary",
    title: "Pub Lesson Approved",
    content: "Pub lesson approved body",
    provider: "openai",
    approvalStatus: "approved",
  });
  const draftLessonApproved = await AIGeneratedContent.create({
    course: course._id,
    lesson: draftLessonInPubMod._id,
    generatedBy: editor._id,
    contentType: "summary",
    title: "Draft Lesson Approved",
    content: "Draft lesson body",
    provider: "openai",
    approvalStatus: "approved",
  });
  const draftModLessonApproved = await AIGeneratedContent.create({
    course: course._id,
    lesson: pubLessonInDraftMod._id,
    generatedBy: editor._id,
    contentType: "summary",
    title: "Draft Mod Lesson Approved",
    content: "Draft mod lesson body",
    provider: "openai",
    approvalStatus: "approved",
  });

  return {
    editor,
    editorToken,
    student,
    studentToken,
    sharedUser,
    sharedToken,
    admin,
    adminToken,
    lostUser,
    lostToken,
    course,
    pubModule,
    draftModule,
    pubLessonInPubMod,
    draftLessonInPubMod,
    pubLessonInDraftMod,
    items: {
      courseLevelApproved,
      courseLevelPending,
      courseLevelRejected,
      pubLessonApproved,
      draftLessonApproved,
      draftModLessonApproved,
    },
  };
}

describe("GET /api/ai/generate and GET /api/ai/generate/[contentId] access control", () => {
  it("prevents non-editors and shared-with users from bypassing approvalStatus via ?status or seeing unpublished lesson/module content", async () => {
    const f = await setupCourseContentFixture();
    const expectedVisibleIds = [
      f.items.courseLevelApproved._id.toString(),
      f.items.pubLessonApproved._id.toString(),
    ].sort();

    for (const token of [f.studentToken, f.sharedToken]) {
      // Without status filter: only approved course-level and approved published-lesson-in-published-module
      const resAll = await listGenerated(
        buildRequest("GET", `/api/ai/generate?courseId=${f.course._id}`, { token })
      );
      expect(resAll.status).toBe(200);
      const { contents: allContents } = await resAll.json();
      expect(allContents.map((c: { _id: string }) => c._id).sort()).toEqual(expectedVisibleIds);

      // ?status=approved returns the same visible subset
      const resApproved = await listGenerated(
        buildRequest("GET", `/api/ai/generate?courseId=${f.course._id}&status=approved`, { token })
      );
      expect(resApproved.status).toBe(200);
      const { contents: approvedContents } = await resApproved.json();
      expect(approvedContents.map((c: { _id: string }) => c._id).sort()).toEqual(expectedVisibleIds);

      // ?status=pending and ?status=rejected MUST NOT expose pending/rejected content
      for (const blockedStatus of ["pending", "rejected"]) {
        const resBlocked = await listGenerated(
          buildRequest("GET", `/api/ai/generate?courseId=${f.course._id}&status=${blockedStatus}`, { token })
        );
        expect(resBlocked.status).toBe(200);
        const { contents } = await resBlocked.json();
        expect(contents).toEqual([]);
      }

      // Detail endpoint enforces the same rules
      const okCourse = await getGeneratedById(
        buildRequest("GET", `/api/ai/generate/${f.items.courseLevelApproved._id}`, { token }),
        { params: Promise.resolve({ contentId: f.items.courseLevelApproved._id.toString() }) }
      );
      expect(okCourse.status).toBe(200);

      const okLesson = await getGeneratedById(
        buildRequest("GET", `/api/ai/generate/${f.items.pubLessonApproved._id}`, { token }),
        { params: Promise.resolve({ contentId: f.items.pubLessonApproved._id.toString() }) }
      );
      expect(okLesson.status).toBe(200);

      for (const hidden of [
        f.items.courseLevelPending,
        f.items.courseLevelRejected,
        f.items.draftLessonApproved,
        f.items.draftModLessonApproved,
      ]) {
        const hiddenRes = await getGeneratedById(
          buildRequest("GET", `/api/ai/generate/${hidden._id}`, { token }),
          { params: Promise.resolve({ contentId: hidden._id.toString() }) }
        );
        expect(hiddenRes.status).toBe(404);
      }
    }
  });

  it("allows editors and admins to view all statuses and draft lesson/module content", async () => {
    const f = await setupCourseContentFixture();

    for (const token of [f.editorToken, f.adminToken]) {
      const resAll = await listGenerated(
        buildRequest("GET", `/api/ai/generate?courseId=${f.course._id}`, { token })
      );
      expect(resAll.status).toBe(200);
      const { contents } = await resAll.json();
      expect(contents).toHaveLength(6);

      const resPending = await listGenerated(
        buildRequest("GET", `/api/ai/generate?courseId=${f.course._id}&status=pending`, { token })
      );
      expect(resPending.status).toBe(200);
      const { contents: pending } = await resPending.json();
      expect(pending).toHaveLength(1);
      expect(pending[0]._id).toBe(f.items.courseLevelPending._id.toString());

      const detailDraftMod = await getGeneratedById(
        buildRequest("GET", `/api/ai/generate/${f.items.draftModLessonApproved._id}`, { token }),
        { params: Promise.resolve({ contentId: f.items.draftModLessonApproved._id.toString() }) }
      );
      expect(detailDraftMod.status).toBe(200);
    }
  });

  it("rejects lost-access users and handles soft-deleted courses cleanly", async () => {
    const f = await setupCourseContentFixture();

    const lostList = await listGenerated(
      buildRequest("GET", `/api/ai/generate?courseId=${f.course._id}`, { token: f.lostToken })
    );
    expect(lostList.status).toBe(403);

    const lostDetail = await getGeneratedById(
      buildRequest("GET", `/api/ai/generate/${f.items.courseLevelApproved._id}`, { token: f.lostToken }),
      { params: Promise.resolve({ contentId: f.items.courseLevelApproved._id.toString() }) }
    );
    expect(lostDetail.status).toBe(403);

    // Soft-delete course -> 404 (never 500)
    await Course.findByIdAndUpdate(f.course._id, { deletedAt: new Date() });

    const deletedList = await listGenerated(
      buildRequest("GET", `/api/ai/generate?courseId=${f.course._id}`, { token: f.editorToken })
    );
    expect(deletedList.status).toBe(404);

    const deletedDetail = await getGeneratedById(
      buildRequest("GET", `/api/ai/generate/${f.items.courseLevelApproved._id}`, { token: f.editorToken }),
      { params: Promise.resolve({ contentId: f.items.courseLevelApproved._id.toString() }) }
    );
    expect(deletedDetail.status).toBe(404);
  });

  it("does not limit admins in the no-courseId branch when the admin owns a course", async () => {
    const f = await setupCourseContentFixture();

    // Admin owns their own course with generated content
    const { course: adminCourse } = await createTestCourse(f.admin._id.toString(), {
      owner: f.admin._id,
      title: "Admin Own Course",
    });
    const adminContent = await AIGeneratedContent.create({
      course: adminCourse._id,
      generatedBy: f.admin._id,
      contentType: "summary",
      title: "Admin Course Content",
      content: "Admin content body",
      provider: "openai",
      approvalStatus: "pending",
    });

    // Soft-deleted course content should be excluded even for admin
    const { course: deletedCourse } = await createTestCourse(f.editor._id.toString(), {
      owner: f.editor._id,
      title: "Deleted Course",
    });
    const deletedContent = await AIGeneratedContent.create({
      course: deletedCourse._id,
      generatedBy: f.editor._id,
      contentType: "summary",
      title: "Deleted Course Content",
      content: "Should not appear",
      provider: "openai",
      approvalStatus: "approved",
    });
    await Course.findByIdAndUpdate(deletedCourse._id, { deletedAt: new Date() });

    // Content can also outlive a course that was purged from the trash
    const purgedContent = await AIGeneratedContent.create({
      course: new mongoose.Types.ObjectId(),
      generatedBy: f.editor._id,
      contentType: "summary",
      title: "Purged Course Content",
      content: "Should not appear",
      provider: "openai",
      approvalStatus: "approved",
    });

    // Admin sees BOTH their own course content AND editor's course content
    const adminRes = await listGenerated(
      buildRequest("GET", "/api/ai/generate", { token: f.adminToken })
    );
    expect(adminRes.status).toBe(200);
    const { contents: adminContents } = await adminRes.json();
    const adminReturnedIds = adminContents.map((c: { _id: string }) => c._id);
    expect(adminReturnedIds).toContain(adminContent._id.toString());
    expect(adminReturnedIds).toContain(f.items.courseLevelApproved._id.toString());
    expect(adminReturnedIds).toContain(f.items.courseLevelPending._id.toString());
    expect(adminReturnedIds).not.toContain(deletedContent._id.toString());
    expect(adminReturnedIds).not.toContain(purgedContent._id.toString());

    // Non-admin editor only sees content for courses they own/instruct
    const editorRes = await listGenerated(
      buildRequest("GET", "/api/ai/generate", { token: f.editorToken })
    );
    expect(editorRes.status).toBe(200);
    const { contents: editorContents } = await editorRes.json();
    const editorReturnedIds = editorContents.map((c: { _id: string }) => c._id);
    expect(editorReturnedIds).toContain(f.items.courseLevelApproved._id.toString());
    expect(editorReturnedIds).not.toContain(adminContent._id.toString());

    // Non-editors and shared-with users without owned courses get 403
    for (const token of [f.studentToken, f.sharedToken, f.lostToken]) {
      const denied = await listGenerated(buildRequest("GET", "/api/ai/generate", { token }));
      expect(denied.status).toBe(403);
    }
  });
});

describe("POST /api/ai/generate lesson ownership and pre-charge validation", () => {
  it("rejects a lessonId from another course with 404 before any credit charge or provider call (even if user owns both courses or is admin)", async () => {
    const { user: owner, token: ownerToken } = await createTestUser();
    const { token: adminToken } = await createTestUser({ role: "admin" });

    const { course: courseA } = await createTestCourse(owner._id.toString(), { owner: owner._id });
    const { course: courseB } = await createTestCourse(owner._id.toString(), { owner: owner._id });
    const { module: moduleB } = await createTestModule(courseB._id, { isPublished: true });
    const lessonInB = await Lesson.create({
      title: "Lesson in B",
      module: moduleB._id,
      content: "Course B lesson",
      isPublished: true,
    });

    for (const token of [ownerToken, adminToken]) {
      const res = await postGenerate(
        buildRequest("POST", "/api/ai/generate", {
          token,
          body: {
            courseId: courseA._id.toString(),
            lessonId: lessonInB._id.toString(),
            contentType: "summary",
          },
        })
      );
      const { status, data } = await parseResponse<{ error: string }>(res);
      expect(status).toBe(404);
      expect(data.error).toBe("Lesson not found");
    }

    expect(enforceAIRateLimit).not.toHaveBeenCalled();
    expect(resolveProvider).not.toHaveBeenCalled();
    expect(createAIProvider).not.toHaveBeenCalled();
    expect(mockGenerateSummary).not.toHaveBeenCalled();
  });

  it("rejects missing or invalid lessonId before credit charge or provider call", async () => {
    const { user: owner, token: ownerToken } = await createTestUser();
    const { course } = await createTestCourse(owner._id.toString(), { owner: owner._id });

    const missingRes = await postGenerate(
      buildRequest("POST", "/api/ai/generate", {
        token: ownerToken,
        body: {
          courseId: course._id.toString(),
          lessonId: new mongoose.Types.ObjectId().toString(),
          contentType: "summary",
        },
      })
    );
    expect(missingRes.status).toBe(404);

    const invalidRes = await postGenerate(
      buildRequest("POST", "/api/ai/generate", {
        token: ownerToken,
        body: {
          courseId: course._id.toString(),
          lessonId: "not-a-valid-id",
          contentType: "summary",
        },
      })
    );
    expect(invalidRes.status).toBe(400);

    expect(enforceAIRateLimit).not.toHaveBeenCalled();
    expect(resolveProvider).not.toHaveBeenCalled();
    expect(createAIProvider).not.toHaveBeenCalled();
    expect(mockGenerateSummary).not.toHaveBeenCalled();
  });

  it("rejects non-editor, shared-with, and lost-access users before credit charge or provider call", async () => {
    const f = await setupCourseContentFixture();

    for (const token of [f.studentToken, f.sharedToken, f.lostToken]) {
      const res = await postGenerate(
        buildRequest("POST", "/api/ai/generate", {
          token,
          body: {
            courseId: f.course._id.toString(),
            lessonId: f.pubLessonInPubMod._id.toString(),
            contentType: "summary",
          },
        })
      );
      expect(res.status).toBe(403);
    }

    expect(enforceAIRateLimit).not.toHaveBeenCalled();
    expect(createAIProvider).not.toHaveBeenCalled();
    expect(mockGenerateSummary).not.toHaveBeenCalled();
  });

  it("generates content when lessonId belongs to a module of the course", async () => {
    const f = await setupCourseContentFixture();

    const res = await postGenerate(
      buildRequest("POST", "/api/ai/generate", {
        token: f.editorToken,
        body: {
          courseId: f.course._id.toString(),
          lessonId: f.pubLessonInPubMod._id.toString(),
          contentType: "summary",
        },
      })
    );
    expect(res.status).toBe(201);
    expect(enforceAIRateLimit).toHaveBeenCalledTimes(1);
    expect(createAIProvider).toHaveBeenCalledTimes(1);
    expect(mockGenerateSummary).toHaveBeenCalledTimes(1);
  });
});
