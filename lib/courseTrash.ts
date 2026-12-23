import { rm } from "node:fs/promises";
import path from "node:path";
import mongoose from "mongoose";
import {
  AIChatSession,
  AIGeneratedContent,
  Assignment,
  Course,
  Enrollment,
  Lesson,
  Module,
  Notification,
  Report,
  Submission,
} from "@/lib/models";
import type { ICourse } from "@/lib/models/Course";
import * as cache from "@/lib/cache";
import { captureException } from "@/lib/logger";

const MS_PER_DAY = 86_400_000;
const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

/**
 * Sentinel `deletedAt` timestamp stored on a course once permanent purge has
 * begun. Because `Course` has a soft-delete `pre(/^find/)` hook matching
 * `{ deletedAt: null }`, this keeps the course hidden from ordinary queries
 * while preventing concurrent restore requests (which require
 * `deletedAt > PURGING_SENTINEL`) from resurrecting a partially deleted course.
 * If a purge is interrupted before `Course.deleteOne`, a subsequent retry
 * matches `PURGING_SENTINEL` and completes the remaining cleanup.
 */
export const PURGING_SENTINEL = new Date(0);

export const SUBMISSION_UPLOAD_DIR = path.join(
  process.cwd(),
  "data",
  "uploads",
  "submissions"
);

// Single-flight map to serialize concurrent purge attempts in the same process.
const inFlightPurges = new Map<string, Promise<PurgeCourseResult>>();

export function parseCourseTrashDays(
  raw: string | undefined = process.env.COURSE_TRASH_DAYS,
  now: Date = new Date()
): number {
  const value = raw === undefined ? "30" : raw;
  if (!/^\d+$/.test(value)) {
    throw new Error("COURSE_TRASH_DAYS must be a positive integer");
  }

  const days = Number(value);
  if (!Number.isSafeInteger(days) || days < 1) {
    throw new Error("COURSE_TRASH_DAYS must be a positive integer");
  }

  const offsetMs = days * MS_PER_DAY;
  const purgeAt = new Date(now.getTime() + offsetMs);
  const cutoff = new Date(now.getTime() - offsetMs);
  if (
    !Number.isFinite(purgeAt.getTime()) ||
    !Number.isFinite(cutoff.getTime())
  ) {
    throw new Error("COURSE_TRASH_DAYS must be a positive integer");
  }

  return days;
}

export function isAutoPurgeEnabled(
  raw: string | undefined = process.env.COURSE_TRASH_AUTO_PURGE
): boolean {
  return raw === "true";
}

export function getPurgeDate(
  deletedAt: Date,
  days: number | string | undefined = process.env.COURSE_TRASH_DAYS
): Date {
  const parsedDays =
    typeof days === "number"
      ? parseCourseTrashDays(String(days), deletedAt)
      : parseCourseTrashDays(days, deletedAt);
  return new Date(deletedAt.getTime() + parsedDays * MS_PER_DAY);
}

export function getRetentionCutoff(
  now: Date = new Date(),
  days: number | string | undefined = process.env.COURSE_TRASH_DAYS
): Date {
  const parsedDays =
    typeof days === "number"
      ? parseCourseTrashDays(String(days), now)
      : parseCourseTrashDays(days, now);
  return new Date(now.getTime() - parsedDays * MS_PER_DAY);
}

/**
 * Returns the minimum `deletedAt` (exclusive) for a course to be listed in
 * user trash or restored. Always strictly greater than `PURGING_SENTINEL` so
 * a course currently being purged can never be restored.
 */
export function getRestorableAfterDate(options?: {
  respectRetention?: boolean;
  now?: Date;
  retentionDays?: number | string;
}): Date {
  const respectRetention = options?.respectRetention ?? true;
  if (!respectRetention || !isAutoPurgeEnabled()) {
    return PURGING_SENTINEL;
  }

  const cutoff = getRetentionCutoff(options?.now, options?.retentionDays);
  return cutoff.getTime() > PURGING_SENTINEL.getTime()
    ? cutoff
    : PURGING_SENTINEL;
}

export interface RestoreCourseOptions {
  respectRetention?: boolean;
  now?: Date;
  retentionDays?: number | string;
}

/**
 * Atomically restores a soft-deleted course by clearing `deletedAt` only if
 * the course has not been claimed for purge (`deletedAt > PURGING_SENTINEL`)
 * and (when `respectRetention` is true and auto-purge is enabled) has not
 * passed its retention cutoff.
 */
export async function restoreTrashedCourse(
  courseId: string | mongoose.Types.ObjectId,
  options?: RestoreCourseOptions
): Promise<ICourse | null> {
  const courseIdStr = courseId.toString();
  if (!OBJECT_ID_PATTERN.test(courseIdStr)) {
    return null;
  }

  const minDeletedAt = getRestorableAfterDate(options);
  const restored = await Course.findOneAndUpdate(
    {
      _id: new mongoose.Types.ObjectId(courseIdStr),
      deletedAt: { $gt: minDeletedAt },
    },
    { $set: { deletedAt: null } },
    { includeSoftDeleted: true, new: true }
  );

  if (restored) {
    cache.invalidate(`course:${courseIdStr}`);
    cache.invalidatePrefix("courses:published");
    cache.invalidatePrefix("catalog:published");
  }

  return restored;
}

function resolveSafeSubmissionDir(submissionId: string): string | null {
  if (!OBJECT_ID_PATTERN.test(submissionId)) {
    return null;
  }
  const baseDir = path.resolve(SUBMISSION_UPLOAD_DIR);
  const targetDir = path.resolve(baseDir, submissionId);
  const relative = path.relative(baseDir, targetDir);
  if (
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    relative !== submissionId
  ) {
    return null;
  }
  return targetDir;
}

export interface PurgeCourseOptions {
  /**
   * When set (used by automatic retention purging), only courses whose
   * `deletedAt` is at or before `maxDeletedAt` (or already marked with
   * `PURGING_SENTINEL` from a prior interrupted purge) will be claimed.
   * When omitted (used by admin permanent delete), any soft-deleted course
   * will be claimed.
   */
  maxDeletedAt?: Date;
}

export interface PurgeCourseResult {
  purged: boolean;
  reason?: "invalid_id" | "not_found";
}

async function runPurgeCourse(
  courseIdStr: string,
  options?: PurgeCourseOptions
): Promise<PurgeCourseResult> {
  const courseObjectId = new mongoose.Types.ObjectId(courseIdStr);

  // Atomically claim the course for purge before deleting any files or child
  // records. Any concurrent restore either commits before this (turning
  // deletedAt -> null so this claim matches 0 docs) or after this (seeing
  // deletedAt === PURGING_SENTINEL so restore matches 0 docs).
  const claimFilter: Record<string, unknown> = options?.maxDeletedAt
    ? {
        _id: courseObjectId,
        $or: [
          { deletedAt: PURGING_SENTINEL },
          { deletedAt: { $ne: null, $lte: options.maxDeletedAt } },
        ],
      }
    : {
        _id: courseObjectId,
        deletedAt: { $ne: null },
      };

  const claimed = await Course.findOneAndUpdate(
    claimFilter,
    { $set: { deletedAt: PURGING_SENTINEL } },
    { includeSoftDeleted: true, new: false }
  );

  if (!claimed) {
    return { purged: false, reason: "not_found" };
  }

  // 1. Collect all assignments (including soft-deleted) and their submissions
  //    (including soft-deleted) so we can remove uploaded files BEFORE removing
  //    the DB rows that point to them. If interrupted, a retry still finds the
  //    remaining submissions and finishes deleting their files.
  const assignmentDocs = await Assignment.find(
    { course: courseObjectId },
    { _id: 1 },
    { includeSoftDeleted: true }
  ).lean();
  const assignmentIds = assignmentDocs.map((a) => a._id);

  if (assignmentIds.length > 0) {
    const submissionDocs = await Submission.find(
      { assignment: { $in: assignmentIds } },
      { _id: 1 },
      { includeSoftDeleted: true }
    ).lean();

    for (const sub of submissionDocs) {
      const targetDir = resolveSafeSubmissionDir(sub._id.toString());
      if (targetDir) {
        await rm(targetDir, { recursive: true, force: true });
      }
    }

    await Submission.deleteMany({ assignment: { $in: assignmentIds } });
  }

  await Assignment.deleteMany({ course: courseObjectId });

  // 2. Delete lessons before modules so retries can still locate lessons if
  //    interrupted mid-way.
  const moduleDocs = await Module.find(
    { course: courseObjectId },
    { _id: 1 }
  ).lean();
  const moduleIds = moduleDocs.map((m) => m._id);

  if (moduleIds.length > 0) {
    await Lesson.deleteMany({ module: { $in: moduleIds } });
  }
  await Module.deleteMany({ course: courseObjectId });

  // 3. Delete remaining course-owned collections. AuditLog, AIGenerationLog,
  //    AIUsage, and Job records are intentionally retained for audit/billing.
  await Enrollment.deleteMany({ course: courseObjectId });
  await AIChatSession.deleteMany({ course: courseObjectId });
  await AIGeneratedContent.deleteMany({ course: courseObjectId });
  await Report.deleteMany({ course: courseObjectId });
  await Notification.deleteMany({
    $or: [
      { link: `/courses/${courseIdStr}` },
      { link: { $regex: `^/courses/${courseIdStr}/` } },
      { "metadata.courseId": courseIdStr },
      { "metadata.courseId": courseObjectId },
    ],
  });

  // 4. Delete the course itself last, guarded by the purge sentinel.
  await Course.deleteOne({ _id: courseObjectId, deletedAt: PURGING_SENTINEL });

  cache.invalidate(`course:${courseIdStr}`);
  cache.invalidatePrefix("courses:published");
  cache.invalidatePrefix("catalog:published");

  return { purged: true };
}

/**
 * Permanently purges a soft-deleted course, all of its child documents, and
 * all submission files under `data/uploads/submissions`.
 *
 * Shared between admin permanent delete and automatic retention purging.
 * Safe to invoke twice (idempotent), safe if interrupted and retried, and
 * safe against a concurrent restore.
 */
export async function purgeCourse(
  courseId: string | mongoose.Types.ObjectId,
  options?: PurgeCourseOptions
): Promise<PurgeCourseResult> {
  const courseIdStr = courseId.toString();
  if (!OBJECT_ID_PATTERN.test(courseIdStr)) {
    return { purged: false, reason: "invalid_id" };
  }

  while (inFlightPurges.has(courseIdStr)) {
    await inFlightPurges.get(courseIdStr)!.catch(() => {});
  }

  const promise = runPurgeCourse(courseIdStr, options).finally(() => {
    inFlightPurges.delete(courseIdStr);
  });
  inFlightPurges.set(courseIdStr, promise);
  return promise;
}

export interface PurgeExpiredCoursesOptions {
  now?: Date;
  retentionDays?: number | string;
}

export interface PurgeExpiredCoursesResult {
  purgedCount: number;
  failedCount: number;
  skippedCount: number;
}

/**
 * Purges all soft-deleted courses past the configured retention window
 * (`COURSE_TRASH_DAYS`) as well as any previously interrupted purges.
 */
export async function purgeExpiredCourses(
  options?: PurgeExpiredCoursesOptions
): Promise<PurgeExpiredCoursesResult> {
  const cutoff = getRetentionCutoff(options?.now, options?.retentionDays);
  const expired = await Course.find(
    {
      $or: [
        { deletedAt: PURGING_SENTINEL },
        { deletedAt: { $ne: null, $lte: cutoff } },
      ],
    },
    { _id: 1 },
    { includeSoftDeleted: true }
  ).lean();

  let purgedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  for (const doc of expired) {
    try {
      const result = await purgeCourse(doc._id, { maxDeletedAt: cutoff });
      if (result.purged) {
        purgedCount++;
      } else {
        skippedCount++;
      }
    } catch (error) {
      failedCount++;
      captureException(error, {
        operation: "Course purge failed",
        courseId: doc._id.toString(),
      });
    }
  }

  return { purgedCount, failedCount, skippedCount };
}
