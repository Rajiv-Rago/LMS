import { z } from "zod";

// Streaming lesson requests have a 120-second runtime limit. Allow a grace
// period, then treat an abandoned database flag as retryable.
export const LESSON_GENERATION_LEASE_MS = 180_000;
export const LESSON_STREAM_TIMEOUT_MS = 105_000;
export const MAX_KEY_TAKEAWAY_LENGTH = 500;
export const MAX_KEY_TAKEAWAYS_COUNT = 20;

export const generatedLessonContentSchema = z.object({
  content: z.string().trim().min(1, "Lesson content must be non-empty"),
  keyTakeaways: z
    .array(
      z
        .string()
        .trim()
        .min(1, "Key takeaway must be non-empty")
        .max(
          MAX_KEY_TAKEAWAY_LENGTH,
          `Key takeaway cannot exceed ${MAX_KEY_TAKEAWAY_LENGTH} characters`
        )
    )
    .max(
      MAX_KEY_TAKEAWAYS_COUNT,
      `Key takeaways cannot exceed ${MAX_KEY_TAKEAWAYS_COUNT} items`
    ),
});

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

  return result.data;
}

export function isLessonGenerationActive(lesson: {
  generationStatus?: string;
  updatedAt?: Date | string;
}, now = Date.now()): boolean {
  if (lesson.generationStatus !== "generating") return false;
  // Be conservative for legacy records without a timestamp.
  if (!lesson.updatedAt) return true;
  return now - new Date(lesson.updatedAt).getTime() < LESSON_GENERATION_LEASE_MS;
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
 * Whether a lesson in a module should be generated (or retried) by module generation.
 * Skips already-completed lessons and lessons with an active generation lease.
 */
export function isLessonPendingGeneration(lesson: {
  generationStatus?: string;
  updatedAt?: Date | string;
}, now = Date.now()): boolean {
  if (lesson.generationStatus === "completed") return false;
  return !isLessonGenerationActive(lesson, now);
}

/**
 * MongoDB filter matching lessons that `isLessonPendingGeneration` considers pending.
 * Used identically by credit calculation routes and the module generation worker.
 */
export function pendingLessonGenerationFilter(now = Date.now()) {
  return {
    generationStatus: { $ne: "completed" },
    ...availableLessonGenerationFilter(now),
  };
}

/**
 * Whether a lesson had previously completed content before the current attempt,
 * meaning a failed/timed-out/aborted regeneration must restore "completed" status
 * rather than transitioning the lesson to "failed".
 */
export function wasLessonPreviouslyCompleted(lesson: {
  generationStatus?: string;
  content?: string;
}): boolean {
  if (lesson.generationStatus === "completed") return true;
  return lesson.generationStatus === "generating" && Boolean(lesson.content?.trim());
}
