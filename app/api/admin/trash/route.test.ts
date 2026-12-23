import { access, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  connectTestDb,
  clearTestDb,
  disconnectTestDb,
} from "@/__tests__/helpers/db";
import {
  createTestAssignment,
  createTestCourse,
  createTestEnrollment,
  createTestModule,
  createTestUser,
} from "@/__tests__/helpers/fixtures";
import { buildRequest, parseResponse } from "@/__tests__/helpers/api";
import {
  AIChatSession,
  AIGeneratedContent,
  AIGenerationLog,
  AuditLog,
  Course,
  Enrollment,
  Lesson,
  Module,
  Notification,
  Report,
  Submission,
} from "@/lib/models";
import { MIN_PURGE_AGE_MS, PURGING_SENTINEL } from "@/lib/courseTrash";
import { GET, PATCH, DELETE } from "./route";

const SUBMISSION_UPLOAD_DIR = path.join(process.cwd(), "data", "uploads", "submissions");

const createdDirs: string[] = [];
const originalEnv = { ...process.env };

function buildDeleteWithBody(token: string, body: Record<string, unknown>) {
  return new NextRequest("http://localhost:3000/api/admin/trash", {
    method: "DELETE",
    headers: {
      "Content-Type": "application/json",
      "X-Requested-With": "XMLHttpRequest",
      Cookie: buildRequest("GET", "/api/admin/trash", { token }).headers.get("Cookie")!,
    },
    body: JSON.stringify(body),
  });
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
  process.env = { ...originalEnv };
  for (const dir of createdDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

describe("Admin trash API (/api/admin/trash)", () => {
  it("enforces admin role, auth, CSRF, and ObjectId validation", async () => {
    const { token: userToken } = await createTestUser({ role: "user" });
    const { token: adminToken } = await createTestUser({ role: "admin" });

    // Unauthenticated
    expect((await GET(buildRequest("GET", "/api/admin/trash"))).status).toBe(401);
    expect((await PATCH(buildRequest("PATCH", "/api/admin/trash", { body: { courseId: "1" } }))).status).toBe(401);

    // Non-admin -> 403
    expect((await GET(buildRequest("GET", "/api/admin/trash", { token: userToken }))).status).toBe(403);
    expect((await PATCH(buildRequest("PATCH", "/api/admin/trash", { token: userToken, body: { courseId: "1" } }))).status).toBe(403);
    expect((await DELETE(buildDeleteWithBody(userToken, { courseId: "1" }))).status).toBe(403);

    // Missing CSRF -> 403
    expect(
      (await PATCH(new NextRequest("http://localhost:3000/api/admin/trash", { method: "PATCH" }))).status
    ).toBe(403);
    expect(
      (await DELETE(new NextRequest("http://localhost:3000/api/admin/trash", { method: "DELETE" }))).status
    ).toBe(403);

    // Invalid ObjectId -> 400
    expect(
      (await PATCH(buildRequest("PATCH", "/api/admin/trash", { token: adminToken, body: { courseId: "not-an-id" } }))).status
    ).toBe(400);
    expect((await DELETE(buildDeleteWithBody(adminToken, { courseId: "not-an-id" }))).status).toBe(400);
  });

  it("lists soft-deleted courses and allows admin to restore even past retention, but not mid-purge", async () => {
    const { user: teacher } = await createTestUser();
    const { token: adminToken } = await createTestUser({ role: "admin" });
    const { course: oldCourse } = await createTestCourse(teacher._id, { title: "Old Deleted" });
    const { course: purgingCourse } = await createTestCourse(teacher._id, { title: "Purging" });

    await Course.updateOne({ _id: oldCourse._id }, { $set: { deletedAt: new Date("2025-01-01T00:00:00Z") } });
    await Course.updateOne({ _id: purgingCourse._id }, { $set: { deletedAt: PURGING_SENTINEL } });

    process.env.COURSE_TRASH_AUTO_PURGE = "true";

    const listRes = await parseResponse<{
      courses: Array<{ title: string }>;
      pagination: { total: number };
      autoPurgeEnabled: boolean;
      retentionDays: number;
    }>(await GET(buildRequest("GET", "/api/admin/trash", { token: adminToken })));
    expect(listRes.status).toBe(200);
    expect(listRes.data.pagination.total).toBe(2);
    expect(listRes.data.autoPurgeEnabled).toBe(true);
    expect(listRes.data.retentionDays).toBe(30);

    // Admin can restore old course even when auto-purge is enabled
    const restoreOld = await PATCH(
      buildRequest("PATCH", "/api/admin/trash", {
        token: adminToken,
        body: { courseId: oldCourse._id.toString() },
      })
    );
    expect(restoreOld.status).toBe(200);
    expect(await Course.findById(oldCourse._id)).not.toBeNull();

    // Admin cannot restore a course already claimed for purge
    const restorePurging = await PATCH(
      buildRequest("PATCH", "/api/admin/trash", {
        token: adminToken,
        body: { courseId: purgingCourse._id.toString() },
      })
    );
    expect(restorePurging.status).toBe(404);
  });

  it("uses the shared purgeCourse to delete files and all course data while preserving audit/generation logs", async () => {
    const { user: teacher } = await createTestUser();
    const { user: student } = await createTestUser();
    const { token: adminToken } = await createTestUser({ role: "admin" });

    const { course } = await createTestCourse(teacher._id, { title: "To Hard Delete" });
    await Course.updateOne(
      { _id: course._id },
      { $set: { deletedAt: new Date(Date.now() - MIN_PURGE_AGE_MS - 60_000) } }
    );
    const { module: mod } = await createTestModule(course._id);
    const lesson = await Lesson.create({
      title: "L1",
      module: mod._id,
      contentType: "text",
      content: "Body",
      order: 0,
    });
    const { assignment } = await createTestAssignment(course._id, { assignmentType: "project" });
    const submission = await Submission.create({
      assignment: assignment._id,
      student: student._id,
      status: "submitted",
    });

    const submissionDir = path.resolve(SUBMISSION_UPLOAD_DIR, submission._id.toHexString());
    await mkdir(submissionDir, { recursive: true });
    createdDirs.push(submissionDir);
    await writeFile(path.join(submissionDir, "upload.pdf"), "pdf-bytes");

    await createTestEnrollment(course._id, student._id);
    await AIChatSession.create({
      user: student._id,
      course: course._id,
      title: "Chat",
      messages: [],
      provider: "openai",
    });
    await AIGeneratedContent.create({
      course: course._id,
      generatedBy: teacher._id,
      contentType: "quiz",
      title: "Quiz",
      content: "Content",
      provider: "openai",
    });
    await Report.create({
      course: course._id,
      reporter: student._id,
      reason: "spam",
    });
    await Notification.create({
      userId: teacher._id,
      type: "course.enrolled",
      title: "Enrolled",
      message: "Msg",
      link: `/courses/${course._id}`,
    });
    const audit = await AuditLog.create({
      userId: teacher._id,
      action: "course.reported",
      resource: "course",
      resourceId: course._id.toString(),
      ip: "127.0.0.1",
    });
    const genLog = await AIGenerationLog.create({
      user: teacher._id,
      course: course._id,
      generationType: "syllabus",
      provider: "openai",
      aiModel: "gpt-4o-mini",
      prompt: "Prompt",
      status: "completed",
    });

    const first = await DELETE(
      buildDeleteWithBody(adminToken, { courseId: course._id.toString() })
    );
    expect(first.status).toBe(200);

    // Second delete is idempotent and returns 404
    const second = await DELETE(
      buildDeleteWithBody(adminToken, { courseId: course._id.toString() })
    );
    expect(second.status).toBe(404);

    expect(await Course.findOne({ _id: course._id }, null, { includeSoftDeleted: true })).toBeNull();
    expect(await Module.countDocuments({ course: course._id })).toBe(0);
    expect(await Lesson.countDocuments({ _id: lesson._id })).toBe(0);
    expect(await Enrollment.countDocuments({ course: course._id })).toBe(0);
    expect(await AIChatSession.countDocuments({ course: course._id })).toBe(0);
    expect(await AIGeneratedContent.countDocuments({ course: course._id })).toBe(0);
    expect(await Report.countDocuments({ course: course._id })).toBe(0);
    expect(await Notification.countDocuments({ link: `/courses/${course._id}` })).toBe(0);
    expect(await pathExists(submissionDir)).toBe(false);

    // Audit & billing/generation logs preserved
    expect(await AuditLog.findById(audit._id)).not.toBeNull();
    expect(await AIGenerationLog.findById(genLog._id)).not.toBeNull();
  });

  it("returns 409 with retry time when purging a course deleted less than 15 minutes ago, but allows immediate retry for sentinel", async () => {
    const { user: teacher } = await createTestUser();
    const { token: adminToken } = await createTestUser({ role: "admin" });

    const deletedAt = new Date(Date.now() - 2 * 60 * 1000); // 2 minutes ago
    const { course: recent } = await createTestCourse(teacher._id, { title: "Recently Deleted" });
    await Course.updateOne({ _id: recent._id }, { $set: { deletedAt } });

    const res = await DELETE(
      buildDeleteWithBody(adminToken, { courseId: recent._id.toString() })
    );
    const { status, data } = await parseResponse<{ error: string; retryAfter: string }>(res);
    expect(status).toBe(409);
    expect(data.error).toMatch(/too recently/i);
    expect(data.retryAfter).toBe(new Date(deletedAt.getTime() + MIN_PURGE_AGE_MS).toISOString());
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(
      await Course.findOne({ _id: recent._id }, null, { includeSoftDeleted: true })
    ).not.toBeNull();

    // Sentinel course (from an interrupted purge) is immediately retryable
    const { course: interrupted } = await createTestCourse(teacher._id, { title: "Interrupted Purge" });
    await Course.updateOne({ _id: interrupted._id }, { $set: { deletedAt: PURGING_SENTINEL } });

    const retryRes = await DELETE(
      buildDeleteWithBody(adminToken, { courseId: interrupted._id.toString() })
    );
    expect(retryRes.status).toBe(200);
    expect(
      await Course.findOne({ _id: interrupted._id }, null, { includeSoftDeleted: true })
    ).toBeNull();
  });
});
