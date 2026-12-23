import { access, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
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
import {
  AIChatSession,
  AIGeneratedContent,
  AIGenerationLog,
  AIUsage,
  Assignment,
  AuditLog,
  Course,
  Enrollment,
  Job,
  Lesson,
  Module,
  Notification,
  Report,
  Submission,
} from "@/lib/models";
import {
  checkOwnedCourseLimit,
  getPurgeDate,
  getRetentionCutoff,
  isAutoPurgeEnabled,
  MIN_PURGE_AGE_MS,
  parseCourseTrashDays,
  purgeCourse,
  purgeExpiredCourses,
  PURGING_SENTINEL,
  restoreTrashedCourse,
} from "./courseTrash";
import { getStorage } from "@/lib/storage";

const SUBMISSION_UPLOAD_DIR = path.join(process.cwd(), "data", "uploads", "submissions");

const createdDirs: string[] = [];
const originalEnv = { ...process.env };
let usageDayCounter = 0;

async function createSubmissionFile(submissionId: string, filename = "work.txt") {
  const dir = path.resolve(SUBMISSION_UPLOAD_DIR, submissionId);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  const filePath = path.join(dir, filename);
  await writeFile(filePath, "student submission payload");
  return { dir, filePath };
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
  jest.restoreAllMocks();
  for (const dir of createdDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

describe("courseTrash retention helpers", () => {
  it("defaults to 30 days, honors COURSE_TRASH_DAYS, and rejects unsafe values", () => {
    const start = new Date("2026-01-01T00:00:00Z");
    delete process.env.COURSE_TRASH_DAYS;
    expect(parseCourseTrashDays()).toBe(30);
    expect(getPurgeDate(start)).toEqual(new Date("2026-01-31T00:00:00Z"));
    expect(getRetentionCutoff(new Date("2026-01-31T00:00:00Z"))).toEqual(start);

    process.env.COURSE_TRASH_DAYS = "7";
    expect(parseCourseTrashDays()).toBe(7);
    expect(getPurgeDate(start)).toEqual(new Date("2026-01-08T00:00:00Z"));
    expect(getPurgeDate(start, "2")).toEqual(new Date("2026-01-03T00:00:00Z"));

    for (const invalid of ["0", "-1", "oops", "1.2", "", "30d", "99999999999999999"]) {
      expect(() => parseCourseTrashDays(invalid, start)).toThrow("COURSE_TRASH_DAYS");
      expect(() => getPurgeDate(start, invalid)).toThrow("COURSE_TRASH_DAYS");
    }
  });

  it("keeps automatic purging off by default", () => {
    delete process.env.COURSE_TRASH_AUTO_PURGE;
    expect(isAutoPurgeEnabled()).toBe(false);
    expect(isAutoPurgeEnabled("false")).toBe(false);
    expect(isAutoPurgeEnabled("1")).toBe(false);
    expect(isAutoPurgeEnabled("true")).toBe(true);
  });
});

it("keeps submission records when stored files cannot be deleted, then finishes on retry", async () => {
  const { user } = await createTestUser();
  const { course } = await createTestCourse(user._id);
  const { assignment } = await createTestAssignment(course._id, { assignmentType: "project" });
  await Submission.create({ assignment: assignment._id, student: user._id });
  await Course.updateOne(
    { _id: course._id },
    { $set: { deletedAt: new Date(Date.now() - MIN_PURGE_AGE_MS - 1000) } }
  );
  jest.spyOn(getStorage(), "deletePrefix").mockRejectedValueOnce(new Error("storage down"));

  await expect(purgeCourse(course._id)).rejects.toThrow("Failed to delete stored files");
  expect(await Submission.countDocuments({})).toBe(1);

  expect((await purgeCourse(course._id)).purged).toBe(true);
  expect(await Submission.countDocuments({})).toBe(0);
});

describe("purgeCourse completeness, idempotency, interruption & concurrency", () => {
  async function seedFullCourse(ownerId: mongoose.Types.ObjectId, studentId: mongoose.Types.ObjectId, title: string, deletedAt: Date | null) {
    const { course } = await createTestCourse(ownerId, { title, owner: ownerId });
    if (deletedAt) {
      await Course.updateOne({ _id: course._id }, { $set: { deletedAt } });
    }

    const { module: mod } = await createTestModule(course._id, { title: `${title} Mod` });
    const lesson = await Lesson.create({
      title: `${title} Lesson`,
      module: mod._id,
      contentType: "text",
      content: "Lesson body",
      order: 0,
    });

    const { assignment: activeAssignment } = await createTestAssignment(course._id, {
      title: `${title} Active Assignment`,
      assignmentType: "project",
    });
    const { assignment: deletedAssignment } = await createTestAssignment(course._id, {
      title: `${title} Soft Deleted Assignment`,
      assignmentType: "project",
    });
    await Assignment.updateOne(
      { _id: deletedAssignment._id },
      { $set: { deletedAt: new Date() } }
    );

    const activeSubmission = await Submission.create({
      assignment: activeAssignment._id,
      student: studentId,
      status: "submitted",
      files: [
        {
          id: "f1",
          filename: "work.txt",
          originalName: "work.txt",
          url: "/api/files/submissions/placeholder/work.txt",
          mimeType: "text/plain",
          size: 26,
          uploadedAt: new Date(),
        },
      ],
    });
    const deletedSubmission = await Submission.create({
      assignment: deletedAssignment._id,
      student: studentId,
      status: "draft",
      deletedAt: new Date(),
    });

    const activeFile = await createSubmissionFile(activeSubmission._id.toHexString(), "work.txt");
    const deletedFile = await createSubmissionFile(deletedSubmission._id.toHexString(), "old.txt");

    await createTestEnrollment(course._id, studentId);

    await AIChatSession.create({
      user: studentId,
      course: course._id,
      lesson: lesson._id,
      title: "Tutor Chat",
      messages: [{ role: "user", content: "Hello", timestamp: new Date() }],
      provider: "openai",
    });

    await AIGeneratedContent.create({
      course: course._id,
      lesson: lesson._id,
      generatedBy: ownerId,
      contentType: "summary",
      title: "Summary",
      content: "Summary body",
      provider: "openai",
    });

    await Report.create({
      course: course._id,
      reporter: studentId,
      reason: "spam",
      details: "Test report",
    });

    const courseNotifRoot = await Notification.create({
      userId: ownerId,
      type: "course.enrolled",
      title: "New enrollment",
      message: "Enrolled",
      link: `/courses/${course._id}`,
    });
    const courseNotifChild = await Notification.create({
      userId: studentId,
      type: "assignment.graded",
      title: "Assignment graded",
      message: "Graded",
      link: `/courses/${course._id}/assignments/${activeAssignment._id}`,
    });
    const courseNotifMeta = await Notification.create({
      userId: ownerId,
      type: "course.custom",
      title: "Course meta",
      message: "Meta",
      metadata: { courseId: course._id.toString() },
    });
    const upperCourseId = course._id.toString().toUpperCase();
    const courseNotifUpperLink = await Notification.create({
      userId: ownerId,
      type: "course.enrolled",
      title: "Uppercase link",
      message: "Upper link",
      link: `/courses/${upperCourseId}`,
    });
    const courseNotifUpperChildLink = await Notification.create({
      userId: studentId,
      type: "assignment.graded",
      title: "Uppercase child link",
      message: "Upper child",
      link: `/courses/${upperCourseId}/assignments/${activeAssignment._id}`,
    });
    const courseNotifUpperMeta = await Notification.create({
      userId: ownerId,
      type: "course.custom",
      title: "Uppercase meta",
      message: "Upper meta",
      metadata: { courseId: upperCourseId },
    });

    // Preserved audit/billing/operational records
    const auditLog = await AuditLog.create({
      userId: ownerId,
      action: "course.reported",
      resource: "course",
      resourceId: course._id.toString(),
      ip: "127.0.0.1",
    });
    const genLog = await AIGenerationLog.create({
      user: ownerId,
      course: course._id,
      module: mod._id,
      lesson: lesson._id,
      generationType: "syllabus",
      provider: "openai",
      aiModel: "gpt-4o-mini",
      prompt: "Generate",
      tokenUsage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
      status: "completed",
    });
    usageDayCounter++;
    const aiUsage = await AIUsage.create({
      user: ownerId,
      category: "credits",
      dateKey: `2026-12-${String(usageDayCounter).padStart(2, "0")}`,
      count: 3,
    });
    const job = await Job.create({
      type: "ai.generate-syllabus",
      status: "completed",
      userId: ownerId,
      data: { courseId: course._id.toString() },
      result: { courseId: course._id.toString() },
    });

    return {
      course,
      mod,
      lesson,
      activeAssignment,
      deletedAssignment,
      activeSubmission,
      deletedSubmission,
      activeFile,
      deletedFile,
      courseNotifRoot,
      courseNotifChild,
      courseNotifMeta,
      courseNotifUpperLink,
      courseNotifUpperChildLink,
      courseNotifUpperMeta,
      auditLog,
      genLog,
      aiUsage,
      job,
    };
  }

  it("purges all course-owned models and submission files while keeping audit/billing records and other courses", async () => {
    const { user: owner } = await createTestUser();
    const { user: student } = await createTestUser();

    const target = await seedFullCourse(owner._id, student._id, "Target", new Date("2026-01-01T00:00:00Z"));
    const sibling = await seedFullCourse(owner._id, student._id, "SiblingCourse", null);
    const unrelatedNotif = await Notification.create({
      userId: owner._id,
      type: "system.notice",
      title: "Welcome",
      message: "System update",
      link: "/dashboard",
    });

    const result = await purgeCourse(target.course._id);
    expect(result).toEqual({ purged: true });

    // Target course and all owned records are deleted
    expect(
      await Course.findOne({ _id: target.course._id }, null, { includeSoftDeleted: true })
    ).toBeNull();
    expect(await Module.countDocuments({ course: target.course._id })).toBe(0);
    expect(await Lesson.countDocuments({ module: target.mod._id })).toBe(0);
    expect(await Assignment.countDocuments({ course: target.course._id })).toBe(0);
    expect(
      await Submission.countDocuments({
        assignment: { $in: [target.activeAssignment._id, target.deletedAssignment._id] },
      })
    ).toBe(0);
    expect(await Enrollment.countDocuments({ course: target.course._id })).toBe(0);
    expect(await AIChatSession.countDocuments({ course: target.course._id })).toBe(0);
    expect(await AIGeneratedContent.countDocuments({ course: target.course._id })).toBe(0);
    expect(await Report.countDocuments({ course: target.course._id })).toBe(0);
    expect(
      await Notification.countDocuments({
        _id: {
          $in: [
            target.courseNotifRoot._id,
            target.courseNotifChild._id,
            target.courseNotifMeta._id,
            target.courseNotifUpperLink._id,
            target.courseNotifUpperChildLink._id,
            target.courseNotifUpperMeta._id,
          ],
        },
      })
    ).toBe(0);

    // Submission files on disk for both active and soft-deleted submissions are removed
    expect(await pathExists(target.activeFile.dir)).toBe(false);
    expect(await pathExists(target.deletedFile.dir)).toBe(false);

    // Audit, billing, job, and unrelated notifications are preserved
    expect(await AuditLog.findById(target.auditLog._id)).not.toBeNull();
    expect(await AIGenerationLog.findById(target.genLog._id)).not.toBeNull();
    expect(await AIUsage.findById(target.aiUsage._id)).not.toBeNull();
    expect(await Job.findById(target.job._id)).not.toBeNull();
    expect(await Notification.findById(unrelatedNotif._id)).not.toBeNull();

    // Sibling course and its submission files are untouched
    expect(await Course.findById(sibling.course._id)).not.toBeNull();
    expect(await Module.countDocuments({ course: sibling.course._id })).toBe(1);
    expect(await Lesson.countDocuments({ module: sibling.mod._id })).toBe(1);
    expect(await Assignment.countDocuments({ course: sibling.course._id })).toBe(2);
    expect(await Enrollment.countDocuments({ course: sibling.course._id })).toBe(1);
    expect(await Report.countDocuments({ course: sibling.course._id })).toBe(1);
    expect(await pathExists(sibling.activeFile.filePath)).toBe(true);
    expect(await pathExists(sibling.deletedFile.filePath)).toBe(true);
  });

  it("does not purge an active (non-deleted) course", async () => {
    const { user: owner } = await createTestUser();
    const { user: student } = await createTestUser();
    const active = await seedFullCourse(owner._id, student._id, "Active", null);

    const result = await purgeCourse(active.course._id);
    expect(result).toEqual({ purged: false, reason: "not_found" });
    expect(await Course.findById(active.course._id)).not.toBeNull();
    expect(await pathExists(active.activeFile.filePath)).toBe(true);
  });

  it("is idempotent when run twice sequentially or concurrently", async () => {
    const { user: owner } = await createTestUser();
    const { user: student } = await createTestUser();
    const target = await seedFullCourse(owner._id, student._id, "Idempotent", new Date("2026-01-01T00:00:00Z"));

    const first = await purgeCourse(target.course._id);
    const second = await purgeCourse(target.course._id);
    expect(first).toEqual({ purged: true });
    expect(second).toEqual({ purged: false, reason: "not_found" });

    const concurrent = await seedFullCourse(owner._id, student._id, "Concurrent", new Date("2026-01-01T00:00:00Z"));
    const [r1, r2] = await Promise.all([
      purgeCourse(concurrent.course._id),
      purgeCourse(concurrent.course._id),
    ]);
    expect([r1.purged, r2.purged].sort()).toEqual([false, true]);
    expect(
      await Course.findOne({ _id: concurrent.course._id }, null, { includeSoftDeleted: true })
    ).toBeNull();
    expect(await pathExists(concurrent.activeFile.dir)).toBe(false);
  });

  it("recovers cleanly on retry when interrupted mid-purge, keeping files reachable until removed", async () => {
    const { user: owner } = await createTestUser();
    const { user: student } = await createTestUser();
    const target = await seedFullCourse(owner._id, student._id, "Interrupted", new Date("2026-01-01T00:00:00Z"));

    // Simulate interruption right after claiming the course and before DB deletion of submissions/files completes
    const subDeleteSpy = jest
      .spyOn(Submission, "deleteMany")
      .mockRejectedValueOnce(new Error("transient db disconnect"));

    await expect(purgeCourse(target.course._id)).rejects.toThrow("transient db disconnect");
    subDeleteSpy.mockRestore();

    // Course is still in DB marked with PURGING_SENTINEL so retry can finish AND restore is blocked
    const midState = await Course.findOne({ _id: target.course._id }, null, {
      includeSoftDeleted: true,
    });
    expect(midState).not.toBeNull();
    expect(midState!.deletedAt?.getTime()).toBe(PURGING_SENTINEL.getTime());

    // Restore cannot resurrect a half-purged course (even with respectRetention: false)
    expect(await restoreTrashedCourse(target.course._id, { respectRetention: false })).toBeNull();

    // Simulate a file still left on disk (as if crash happened before rm finished)
    await createSubmissionFile(target.activeSubmission._id.toHexString(), "remaining.txt");

    // Retry finishes removing remaining files, child records, and the course itself
    const retryResult = await purgeCourse(target.course._id);
    expect(retryResult).toEqual({ purged: true });
    expect(
      await Course.findOne({ _id: target.course._id }, null, { includeSoftDeleted: true })
    ).toBeNull();
    expect(await Module.countDocuments({ course: target.course._id })).toBe(0);
    expect(await Submission.countDocuments({ assignment: target.activeAssignment._id })).toBe(0);
    expect(await pathExists(target.activeFile.dir)).toBe(false);
  });

  it("is safe against a restore racing with a purge", async () => {
    const { user: owner } = await createTestUser();
    const { user: student } = await createTestUser();
    const target = await seedFullCourse(owner._id, student._id, "RaceRestore", new Date("2026-01-01T00:00:00Z"));

    // Case 1: Restore commits before purge claims -> purge does not touch anything
    const restored = await restoreTrashedCourse(target.course._id, { respectRetention: false });
    expect(restored).not.toBeNull();
    expect(restored!.deletedAt).toBeNull();

    const purgeAfterRestore = await purgeCourse(target.course._id);
    expect(purgeAfterRestore).toEqual({ purged: false, reason: "not_found" });
    expect(await Course.findById(target.course._id)).not.toBeNull();
    expect(await Module.countDocuments({ course: target.course._id })).toBe(1);
    expect(await pathExists(target.activeFile.filePath)).toBe(true);

    // Case 2: Purge claims first, restore attempts mid-purge -> restore fails with null
    await Course.updateOne(
      { _id: target.course._id },
      { $set: { deletedAt: new Date("2026-01-01T00:00:00Z") } }
    );

    let midPurgeRestoreResult: unknown = "unset";
    const origLessonDelete = Lesson.deleteMany.bind(Lesson);
    jest.spyOn(Lesson, "deleteMany").mockImplementation((async (...args: Parameters<typeof Lesson.deleteMany>) => {
      midPurgeRestoreResult = await restoreTrashedCourse(target.course._id, {
        respectRetention: false,
      });
      return origLessonDelete(...args);
    }) as typeof Lesson.deleteMany);

    const purgeResult = await purgeCourse(target.course._id);
    expect(purgeResult).toEqual({ purged: true });
    expect(midPurgeRestoreResult).toBeNull();
    expect(
      await Course.findOne({ _id: target.course._id }, null, { includeSoftDeleted: true })
    ).toBeNull();
  });

  it("enforces the exact 15-minute minimum purge age while allowing immediate sentinel retry", async () => {
    const { user: owner } = await createTestUser();
    const { user: student } = await createTestUser();
    const deletedAt = new Date("2026-06-15T12:00:00.000Z");
    const target = await seedFullCourse(owner._id, student._id, "MinAge", deletedAt);

    // 1 ms before the 15-minute boundary -> blocked with too_recent and retryAfter
    const justBefore = new Date(deletedAt.getTime() + MIN_PURGE_AGE_MS - 1);
    const blocked = await purgeCourse(target.course._id, { now: justBefore });
    expect(blocked).toEqual({
      purged: false,
      reason: "too_recent",
      retryAfter: new Date(deletedAt.getTime() + MIN_PURGE_AGE_MS),
    });
    expect(
      await Course.findOne({ _id: target.course._id }, null, { includeSoftDeleted: true })
    ).not.toBeNull();
    expect(await pathExists(target.activeFile.filePath)).toBe(true);

    // Exact 15-minute boundary -> claimed and purged
    const exactBoundary = new Date(deletedAt.getTime() + MIN_PURGE_AGE_MS);
    const allowed = await purgeCourse(target.course._id, { now: exactBoundary });
    expect(allowed).toEqual({ purged: true });
    expect(
      await Course.findOne({ _id: target.course._id }, null, { includeSoftDeleted: true })
    ).toBeNull();
    expect(await pathExists(target.activeFile.dir)).toBe(false);

    // Course already carrying PURGING_SENTINEL is retryable immediately at any `now`
    const sentinelTarget = await seedFullCourse(owner._id, student._id, "SentinelRetry", PURGING_SENTINEL);
    const sentinelRes = await purgeCourse(sentinelTarget.course._id, { now: deletedAt });
    expect(sentinelRes).toEqual({ purged: true });
    expect(
      await Course.findOne({ _id: sentinelTarget.course._id }, null, { includeSoftDeleted: true })
    ).toBeNull();
  });

  it("captures an in-flight upload write arriving before the 15-minute claim window opens", async () => {
    const { user: owner } = await createTestUser();
    const { user: student } = await createTestUser();
    const { user: lateStudent } = await createTestUser();
    const deletedAt = new Date("2026-06-15T12:00:00.000Z");
    const target = await seedFullCourse(owner._id, student._id, "InFlightUpload", deletedAt);

    // Simulate an already-authorised upload finishing 1 minute after soft-delete
    const lateSubmission = await Submission.create({
      assignment: target.activeAssignment._id,
      student: lateStudent._id,
      status: "submitted",
    });
    const lateFile = await createSubmissionFile(
      lateSubmission._id.toHexString(),
      "late-upload.pdf"
    );

    // Attempted purge 2 minutes after delete is rejected before touching anything
    const earlyPurge = await purgeCourse(target.course._id, {
      now: new Date(deletedAt.getTime() + 2 * 60 * 1000),
    });
    expect(earlyPurge.purged).toBe(false);
    expect(earlyPurge.reason).toBe("too_recent");
    expect(await pathExists(lateFile.filePath)).toBe(true);

    // Once the 15-minute window elapses, purge removes both initial and late-arriving files/records
    const delayedPurge = await purgeCourse(target.course._id, {
      now: new Date(deletedAt.getTime() + MIN_PURGE_AGE_MS),
    });
    expect(delayedPurge).toEqual({ purged: true });
    expect(await Submission.countDocuments({ assignment: target.activeAssignment._id })).toBe(0);
    expect(await pathExists(target.activeFile.dir)).toBe(false);
    expect(await pathExists(lateFile.dir)).toBe(false);
  });
});

describe("checkOwnedCourseLimit", () => {
  it("counts only active (deletedAt: null) owned courses for free users and allows unlimited tiers", async () => {
    const { user } = await createTestUser();
    for (let i = 0; i < 4; i++) {
      await createTestCourse(user._id, { owner: user._id, title: `Active ${i}` });
    }
    const { course: deleted } = await createTestCourse(user._id, {
      owner: user._id,
      title: "Deleted 5th",
    });
    await Course.updateOne({ _id: deleted._id }, { $set: { deletedAt: new Date() } });

    // Soft-deleted course does NOT count toward the 5-course limit
    expect(await checkOwnedCourseLimit(user._id, "free", "generate")).toMatchObject({
      allowed: true,
      currentCount: 4,
      limit: 5,
    });

    // Adding a 5th active course reaches the limit
    await createTestCourse(user._id, { owner: user._id, title: "Active 5th" });
    const blockedGen = await checkOwnedCourseLimit(user._id, "free", "generate");
    expect(blockedGen.allowed).toBe(false);
    expect(blockedGen.error).toMatch(/maximum of 5 generated courses/i);

    const blockedRestore = await checkOwnedCourseLimit(user._id, "free", "restore");
    expect(blockedRestore.allowed).toBe(false);
    expect(blockedRestore.error).toMatch(/maximum of 5 courses/i);

    // Plus and admin tiers are unrestricted
    expect((await checkOwnedCourseLimit(user._id, "plus", "restore")).allowed).toBe(true);
    expect((await checkOwnedCourseLimit(user._id, "admin", "restore")).allowed).toBe(true);
  });
});

describe("purgeExpiredCourses retention boundaries", () => {
  it("purges courses at or past the retention cutoff and keeps newer or active ones", async () => {
    const { user: owner } = await createTestUser();
    const now = new Date("2026-06-15T12:00:00.000Z");
    const days = 7;
    const cutoff = getRetentionCutoff(now, days); // 2026-06-08T12:00:00.000Z

    const { course: older } = await createTestCourse(owner._id, { title: "Older" });
    const { course: exact } = await createTestCourse(owner._id, { title: "ExactBoundary" });
    const { course: fresh } = await createTestCourse(owner._id, { title: "StillFresh" });
    const { course: active } = await createTestCourse(owner._id, { title: "Active" });
    const { course: interrupted } = await createTestCourse(owner._id, { title: "Interrupted" });

    await Course.updateOne({ _id: older._id }, { $set: { deletedAt: new Date(cutoff.getTime() - 1) } });
    await Course.updateOne({ _id: exact._id }, { $set: { deletedAt: cutoff } });
    await Course.updateOne({ _id: fresh._id }, { $set: { deletedAt: new Date(cutoff.getTime() + 1) } });
    await Course.updateOne({ _id: interrupted._id }, { $set: { deletedAt: PURGING_SENTINEL } });

    const summary = await purgeExpiredCourses({ now, retentionDays: days });
    expect(summary).toEqual({ purgedCount: 3, failedCount: 0, skippedCount: 0 });

    expect(await Course.findOne({ _id: older._id }, null, { includeSoftDeleted: true })).toBeNull();
    expect(await Course.findOne({ _id: exact._id }, null, { includeSoftDeleted: true })).toBeNull();
    expect(await Course.findOne({ _id: interrupted._id }, null, { includeSoftDeleted: true })).toBeNull();

    // 1ms newer than cutoff and active course are kept
    expect(await Course.findOne({ _id: fresh._id }, null, { includeSoftDeleted: true })).not.toBeNull();
    expect(await Course.findById(active._id)).not.toBeNull();
  });

  it("continues purging remaining expired courses if one fails", async () => {
    const { user: owner } = await createTestUser();
    const now = new Date("2026-06-15T12:00:00.000Z");
    const expiredAt = new Date("2026-05-01T00:00:00.000Z");

    const { course: c1 } = await createTestCourse(owner._id, { title: "Fail First" });
    const { course: c2 } = await createTestCourse(owner._id, { title: "Succeed Second" });
    await Course.updateMany(
      { _id: { $in: [c1._id, c2._id] } },
      { $set: { deletedAt: expiredAt } }
    );

    const origDelete = Assignment.deleteMany.bind(Assignment);
    let calls = 0;
    jest.spyOn(Assignment, "deleteMany").mockImplementation((async (...args: Parameters<typeof Assignment.deleteMany>) => {
      calls++;
      if (calls === 1) {
        throw new Error("simulated failure on first course");
      }
      return origDelete(...args);
    }) as typeof Assignment.deleteMany);

    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const summary = await purgeExpiredCourses({ now, retentionDays: 30 });
    expect(summary).toEqual({ purgedCount: 1, failedCount: 1, skippedCount: 0 });
    expect(errorSpy).toHaveBeenCalled();

    // One course purged, the failed one remains with PURGING_SENTINEL for the next pass
    const remaining = await Course.find(
      { _id: { $in: [c1._id, c2._id] } },
      null,
      { includeSoftDeleted: true }
    );
    expect(remaining).toHaveLength(1);
    expect(remaining[0].deletedAt?.getTime()).toBe(PURGING_SENTINEL.getTime());
  });
});
