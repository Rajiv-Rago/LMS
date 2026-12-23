import { z } from "zod";

// Streaming lesson requests have a 120-second runtime limit. Allow a grace
// period, then treat an abandoned database flag as retryable.
export const LESSON_GENERATION_LEASE_MS = 180_000;
export const LESSON_STREAM_TIMEOUT_MS = 105_000;
export const RESOURCE_REFRESH_LEASE_MS = 120_000;
export const MODULE_RESERVATION_TTL_MS = 30 * 60 * 1000; // 30 minutes to cover queue wait
export const MAX_KEY_TAKEAWAY_LENGTH = 500;
export const MAX_KEY_TAKEAWAYS_COUNT = 20;

export const generatedLessonContentSchema = z.object({
  content: z.string().trim().min(1, "Lesson content must be non-empty"),
  keyTakeaways: z.array(z.string()),
});

/**
 * Validates generated lesson content strictly (non-empty trimmed content, string
 * array takeaways) and normalizes takeaways so paid generations are not failed
 * solely for excess/overlong/blank takeaways: blank entries are dropped, at most
 * 20 are kept, and any entry over 500 chars is shortened to <= 500 chars.
 */
export function validateGeneratedLessonContent(input: unknown): {
  content: string;
  keyTakeaways: string[];
} {
  if (
    !input ||
    typeof input !== "object" ||
    !("content" in input) ||
    !("keyTakeaways" in input)
  ) {
    throw new Error("Invalid lesson content structure: missing required fields");
  }

  const result = generatedLessonContentSchema.safeParse(input);
  if (!result.success) {
    throw new Error(
      `Invalid lesson content structure: ${result.error.issues[0]?.message ?? "validation failed"}`
    );
  }

  const normalizedTakeaways = result.data.keyTakeaways
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, MAX_KEY_TAKEAWAYS_COUNT)
    .map((item) =>
      item.length > MAX_KEY_TAKEAWAY_LENGTH
        ? item.slice(0, MAX_KEY_TAKEAWAY_LENGTH).trimEnd()
        : item
    );

  return {
    content: result.data.content,
    keyTakeaways: normalizedTakeaways,
  };
}

export function hasSavedLessonContent(lesson: {
  content?: string | null;
}): boolean {
  return Boolean(lesson.content?.trim());
}

export function isLessonGenerationActive(
  lesson: {
    generationStatus?: string | null;
    updatedAt?: Date | string;
  },
  now = Date.now()
): boolean {
  if (lesson.generationStatus !== "generating") return false;
  // Be conservative for legacy records without a timestamp.
  if (!lesson.updatedAt) return true;
  return now - new Date(lesson.updatedAt).getTime() < LESSON_GENERATION_LEASE_MS;
}

export function isResourceRefreshActive(
  lesson: { resourceRefreshStartedAt?: Date | string | null },
  now = Date.now()
): boolean {
  if (!lesson.resourceRefreshStartedAt) return false;
  return (
    now - new Date(lesson.resourceRefreshStartedAt).getTime() <
    RESOURCE_REFRESH_LEASE_MS
  );
}

/**
 * Effective display status for a lesson. An expired "generating" lease with
 * saved non-blank content is shown as "completed" everywhere; without saved
 * content it is shown as "failed".
 */
export function resolveEffectiveLessonStatus(
  lesson: {
    generationStatus?: string | null;
    content?: string | null;
    updatedAt?: Date | string;
  },
  now = Date.now()
): string | undefined {
  if (
    lesson.generationStatus === "generating" &&
    !isLessonGenerationActive(lesson, now)
  ) {
    return hasSavedLessonContent(lesson) ? "completed" : "failed";
  }
  return lesson.generationStatus ?? undefined;
}

/**
 * Rewrites, in place, the status of serialized lessons whose generation lease
 * has expired, so every view agrees. Unpopulated ids are left alone.
 */
export function applyEffectiveLessonStatus(lessons: unknown): void {
  if (!Array.isArray(lessons)) return;
  for (const lesson of lessons) {
    if (lesson?.generationStatus === "generating") {
      lesson.generationStatus = resolveEffectiveLessonStatus(lesson);
    }
  }
}

/**
 * Whether a lesson contains manually authored content (or a video URL) without
 * an AI generationStatus. Explicit single-lesson regeneration must preserve its
 * undefined status and content if the regeneration fails.
 */
export function isAuthoredLesson(lesson: {
  generationStatus?: string | null;
  content?: string | null;
  videoUrl?: string | null;
}): boolean {
  return (
    !lesson.generationStatus &&
    (hasSavedLessonContent(lesson) || Boolean(lesson.videoUrl?.trim()))
  );
}

export function availableLessonGenerationFilter(now = Date.now()) {
  return {
    $or: [
      { generationStatus: { $ne: "generating" as const } },
      { updatedAt: { $lte: new Date(now - LESSON_GENERATION_LEASE_MS) } },
    ],
  };
}

/**
 * Shared atomic claim filter for streaming and queued lesson generation.
 * Excludes lessons with an active generation lease OR an active resource refresh.
 */
export function availableLessonClaimFilter(now = Date.now()) {
  return {
    $and: [
      availableLessonGenerationFilter(now),
      {
        $or: [
          { resourceRefreshStartedAt: null },
          {
            resourceRefreshStartedAt: {
              $lte: new Date(now - RESOURCE_REFRESH_LEASE_MS),
            },
          },
        ],
      },
    ],
  };
}

/**
 * Shared atomic reservation filter for modules using dedicated reservation fields
 * (independent of updatedAt). A module is available if it has no reservation id
 * or its reservation expiry has passed.
 */
export function availableModuleReservationFilter(now = Date.now()) {
  return {
    $or: [
      { generationReservationId: null },
      { generationReservationExpiresAt: { $lte: new Date(now) } },
    ],
  };
}

/**
 * Single shared predicate for bulk generation (counting, billing, and claiming):
 * A lesson is pending iff it is a text lesson with NO saved non-blank content
 * (and no videoUrl), no active generation lease, and no active resource refresh —
 * regardless of its generationStatus.
 */
export function isLessonPendingGeneration(
  lesson: {
    contentType?: string;
    generationStatus?: string | null;
    content?: string | null;
    videoUrl?: string | null;
    updatedAt?: Date | string;
    resourceRefreshStartedAt?: Date | string | null;
  },
  now = Date.now()
): boolean {
  if (lesson.contentType === "video" || lesson.contentType === "file") {
    return false;
  }
  if (hasSavedLessonContent(lesson) || Boolean(lesson.videoUrl?.trim())) {
    return false;
  }
  if (isLessonGenerationActive(lesson, now)) return false;
  if (isResourceRefreshActive(lesson, now)) return false;
  return true;
}

/**
 * MongoDB filter matching `isLessonPendingGeneration` identically across
 * credit calculation routes and the module generation worker.
 */
export function pendingLessonGenerationFilter(now = Date.now()) {
  return {
    contentType: { $nin: ["video", "file"] as ("video" | "file")[] },
    content: { $not: /\S/ },
    videoUrl: { $not: /\S/ },
    ...availableLessonClaimFilter(now),
  };
}

/**
 * Whether a lesson had previously completed content before the current attempt,
 * meaning a failed/timed-out/aborted regeneration must restore "completed" status
 * rather than transitioning the lesson to "failed".
 */
export function wasLessonPreviouslyCompleted(lesson: {
  generationStatus?: string | null;
  content?: string | null;
}): boolean {
  if (lesson.generationStatus === "completed") return true;
  return (
    lesson.generationStatus === "generating" && hasSavedLessonContent(lesson)
  );
}

/**
 * Runs a queued AI provider call under a deadline shorter than the lesson lease,
 * aborting its AbortSignal and rejecting cleanly before the lease can expire.
 */
export async function withLessonGenerationDeadline<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs = LESSON_STREAM_TIMEOUT_MS
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadlinePromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const timeoutError = new Error("Lesson generation timed out");
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });

  try {
    return await Promise.race([fn(controller.signal), deadlinePromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
