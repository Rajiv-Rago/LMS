import { z } from "zod";

// Streaming lesson requests have a 120-second runtime limit. Allow a grace
// period, then treat an abandoned database flag as retryable.
export const LESSON_GENERATION_LEASE_MS = 180_000;
export const LESSON_STREAM_TIMEOUT_MS = 105_000;
export const RESOURCE_REFRESH_LEASE_MS = 120_000;
export const MODULE_GENERATION_LEASE_MS = 5 * 60 * 1000;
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
 * Whether a lesson contains instructor/manually authored content (or a video URL)
 * without an AI generationStatus. Bulk generation must never overwrite or charge
 * for authored lessons.
 */
export function isAuthoredLesson(lesson: {
  generationStatus?: string | null;
  content?: string | null;
  videoUrl?: string | null;
}): boolean {
  return (
    !lesson.generationStatus &&
    (Boolean(lesson.content?.trim()) || Boolean(lesson.videoUrl?.trim()))
  );
}

export function availableLessonGenerationFilter(now = Date.now()) {
  return {
    $or: [
      { generationStatus: { $ne: "generating" } },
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
 * Shared atomic reservation filter for modules. Excludes modules with an active
 * generation reservation lease while allowing crashed reservations past the lease
 * deadline to be reclaimed.
 */
export function availableModuleGenerationFilter(now = Date.now()) {
  return {
    $or: [
      { contentStatus: { $ne: "generating" } },
      { updatedAt: { $lte: new Date(now - MODULE_GENERATION_LEASE_MS) } },
    ],
  };
}

/**
 * Whether a lesson in a module should be generated (or retried) by bulk module
 * generation. Excludes completed lessons, video/file lessons, authored lessons
 * (real content or videoUrl without generationStatus), actively generating
 * lessons, and lessons with an active resource refresh.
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
  if (lesson.generationStatus === "completed") return false;
  if (isAuthoredLesson(lesson)) return false;
  if (isLessonGenerationActive(lesson, now)) return false;
  if (isResourceRefreshActive(lesson, now)) return false;
  return true;
}

/**
 * MongoDB filter matching lessons that `isLessonPendingGeneration` considers pending.
 * Used identically by credit calculation routes and the module generation worker.
 */
export function pendingLessonGenerationFilter(now = Date.now()) {
  return {
    contentType: { $nin: ["video", "file"] },
    $and: [
      { generationStatus: { $ne: "completed" } },
      {
        $or: [
          { generationStatus: { $in: ["skeleton", "failed", "generating"] } },
          {
            generationStatus: null,
            content: { $not: /\S/ },
            videoUrl: { $not: /\S/ },
          },
        ],
      },
      ...availableLessonClaimFilter(now).$and,
    ],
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
    lesson.generationStatus === "generating" && Boolean(lesson.content?.trim())
  );
}
