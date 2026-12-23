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
import type { SubscriptionTier } from "@/lib/auth/types";
import * as cache from "@/lib/cache";
import { captureException } from "@/lib/logger";

const MS_PER_DAY = 86_400_000;
const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;

/**
 * Minimum age a soft-deleted course must reach before it can be permanently
 * purged. New requests cannot load a soft-deleted course, and waiting 15
 * minutes gives any already-authorized in-flight requests (uploads,
 * submissions, enrollments, AI content writes) time to finish before purge
 * removes child records and files.
 */
export const MIN_PURGE_AGE_MS = 15 * 60 * 1000;

/**
 * Maximum number of active (non-deleted) owned courses allowed per
 * subscription tier. Shared between course generation and non-admin trash
 * restore so delete -> generate -> restore cannot bypass the limit.
 */
export const MAX_OWNED_COURSES: Record<SubscriptionTier, number> = {
  free: 5,
  plus: Infinity,
  admin: Infinity,
};

/**
 * Sentinel `deletedAt` timestamp stored on a course once permanent purge has
 * begun. Because `Course` has a soft-delete `pre(/^find/)` hook matching
 * `{ deletedAt: null }`, this keeps the course hidden from ordinary queries
 * while preventing concurrent restore requests (which require
 * `deletedAt > PURGING_SENTINEL`) from resurrecting a partially deleted course.
 * If a purge is interrupted before `Course.deleteOne`, a subsequent retry
 * matches `PURGING_SENTINEL` and completes the remaining cleanup immediately.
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

export interface OwnedCourseLimitResult {
  allowed: boolean;
  limit: number;
  currentCount: number;
  error?: string;
}

/**
 * Shared owned-course limit check used by both course generation and
 * non-admin course restore. Explicitly filters `{ deletedAt: null }` because
 * `countDocuments` bypasses Mongoose's `pre(/^find/)` soft-delete hook.
 */
export async function checkOwnedCourseLimit(
  ownerId: string | mongoose.Types.ObjectId,
  tier: SubscriptionTier,
  action: "generate" | "restore" = "generate"
): Promise<OwnedCourseLimitResult> {
  const limit = MAX_OWNED_COURSES[tier];
  if (!Number.isFinite(limit)) {
    return { allowed: true, limit, currentCount: 0 };
  }

  const currentCount = await Course.countDocuments({
    owner: ownerId,
    deletedAt: null,
  });

  if (currentCount >= limit) {
    const error =
      action === "restore"
        ? `You've reached the maximum of ${limit} courses. Delete another course before restoring this one.`
        : `You've reached the maximum of ${limit} generated courses. Delete a course to create a new one.`;
    return { allowed: false, limit, currentCount, error };
  }

  return { allowed: true, limit, currentCount };
}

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
   * `deletedAt` is at or before `maxDeletedAt` (and at least
   * `MIN_PURGE_AGE_MS` old), or already marked with `PURGING_SENTINEL` from a
   * prior interrupted purge, will be claimed. When omitted (used by admin
   * permanent delete), any soft-deleted course at least `MIN_PURGE_AGE_MS`
   * old (or carrying `PURGING_SENTINEL`) will be claimed.
   */
  maxDeletedAt?: Date;
  /** Reference timestamp for minimum purge age checks (defaults to `new Date()`). */
  now?: Date;
}

export interface PurgeCourseResult {
  purged: boolean;
  reason?: "invalid_id" | "not_found" | "too_recent";
  retryAfter?: Date;
}

async function runPurgeCourse(
  courseIdStr: string,
  options?: PurgeCourseOptions
): Promise<PurgeCourseResult> {
  const courseObjectId = new mongoose.Types.ObjectId(courseIdStr);
  const now = options?.now ?? new Date();
  const minAgeCutoff = new Date(now.getTime() - MIN_PURGE_AGE_MS);
  const effectiveMaxDeletedAt = options?.maxDeletedAt
    ? new Date(Math.min(options.maxDeletedAt.getTime(), minAgeCutoff.getTime()))
    : minAgeCutoff;

  // Atomically claim the course for purge before deleting any files or child
  // records. Enforces the minimum purge age inside the claim so in-flight
  // requests authorised before soft-delete have time to finish, while keeping
  // interrupted purges (PURGING_SENTINEL) retryable immediately. Any
  // concurrent restore either commits before this (turning deletedAt -> null
  // so this claim matches 0 docs) or after this (seeing PURGING_SENTINEL so
  // restore matches 0 docs).
  const claimFilter: Record<string, unknown> = {
    _id: courseObjectId,
    $or: [
      { deletedAt: PURGING_SENTINEL },
      { deletedAt: { $ne: null, $lte: effectiveMaxDeletedAt } },
    ],
  };

  const claimed = await Course.findOneAndUpdate(
    claimFilter,
    { $set: { deletedAt: PURGING_SENTINEL } },
    { includeSoftDeleted: true, new: false }
  );

  if (!claimed) {
    // Distinguish a recently deleted course (blocked by MIN_PURGE_AGE_MS)
    // from a missing, active, or non-expired course.
    const recent = await Course.findOne(
      { _id: courseObjectId, deletedAt: { $gt: minAgeCutoff } },
      { deletedAt: 1 },
      { includeSoftDeleted: true }
    ).lean();

    if (recent?.deletedAt) {
      const deletedTime = new Date(recent.deletedAt).getTime();
      const withinRetentionFilter =
        !options?.maxDeletedAt || deletedTime <= options.maxDeletedAt.getTime();
      if (withinRetentionFilter) {
        return {
          purged: false,
          reason: "too_recent",
          retryAfter: new Date(deletedTime + MIN_PURGE_AGE_MS),
        };
      }
    }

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
  //    Match course IDs case-insensitively in notification links/metadata.
  await Enrollment.deleteMany({ course: courseObjectId });
  await AIChatSession.deleteMany({ course: courseObjectId });
  await AIGeneratedContent.deleteMany({ course: courseObjectId });
  await Report.deleteMany({ course: courseObjectId });
  await Notification.deleteMany({
    $or: [
      { link: { $regex: `^/courses/${courseIdStr}(?:/|$)`, $options: "i" } },
      { "metadata.courseId": { $regex: `^${courseIdStr}$`, $options: "i" } },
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
 * Safe to invoke twice (idempotent), safe if interrupted and retried, safe
 * against a concurrent restore, and enforces a 15-minute minimum purge age
 * for non-sentinel courses so in-flight writes finish first.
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
 * (`COURSE_TRASH_DAYS`) and minimum purge age (`MIN_PURGE_AGE_MS`), as well
 * as any previously interrupted purges.
 */
export async function purgeExpiredCourses(
  options?: PurgeExpiredCoursesOptions
): Promise<PurgeExpiredCoursesResult> {
  const now = options?.now ?? new Date();
  const retentionCutoff = getRetentionCutoff(now, options?.retentionDays);
  const effectiveCutoff = new Date(
    Math.min(retentionCutoff.getTime(), now.getTime() - MIN_PURGE_AGE_MS)
  );

  const expired = await Course.find(
    {
      $or: [
        { deletedAt: PURGING_SENTINEL },
        { deletedAt: { $ne: null, $lte: effectiveCutoff } },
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
      const result = await purgeCourse(doc._id, {
        maxDeletedAt: retentionCutoff,
        now,
      });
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
