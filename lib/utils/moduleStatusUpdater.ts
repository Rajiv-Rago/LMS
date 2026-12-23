import { Module, Lesson } from "@/lib/models";
import {
  LESSON_GENERATION_LEASE_MS,
  availableModuleReservationFilter,
} from "@/lib/utils/lessonGeneration";

export type ModuleContentStatus = "skeleton" | "generating" | "completed" | "failed";

/**
 * Calculates the content status for a module based on its lessons, agreeing
 * with the bulk-generation rule:
 * - A lesson with saved non-blank content is never failed or skeleton (only
 *   "generating" while its lease is active; otherwise "completed").
 * - A text lesson with no saved non-blank content and an expired "generating"
 *   lease counts as "failed".
 * - Precedence: failed > generating > skeleton > completed.
 */
export async function calculateModuleStatus(
  moduleId: string,
  now = Date.now()
): Promise<ModuleContentStatus> {
  const leaseCutoff = new Date(now - LESSON_GENERATION_LEASE_MS);
  const [failedCount, skeletonCount, generatingCount] = await Promise.all([
    Lesson.countDocuments({
      module: moduleId,
      contentType: { $nin: ["video", "file"] },
      content: { $not: /\S/ },
      videoUrl: { $not: /\S/ },
      $or: [
        { generationStatus: "failed" },
        {
          generationStatus: "generating",
          updatedAt: { $lte: leaseCutoff },
        },
      ],
    }),
    Lesson.countDocuments({
      module: moduleId,
      contentType: { $nin: ["video", "file"] },
      content: { $not: /\S/ },
      videoUrl: { $not: /\S/ },
      // Includes "completed" with blank content, which bulk still treats as pending.
      generationStatus: { $nin: ["failed", "generating"] },
    }),
    Lesson.countDocuments({
      module: moduleId,
      generationStatus: "generating",
      $or: [{ updatedAt: { $gt: leaseCutoff } }, { updatedAt: null }],
    }),
  ]);

  if (failedCount > 0) return "failed";
  if (generatingCount > 0) return "generating";
  if (skeletonCount > 0) return "skeleton";
  return "completed";
}

/**
 * Recalculates and updates contentStatus for a module ONLY when it is not held
 * by an active reservation. Never clears a module reservation.
 */
export async function recalculateModuleStatus(
  moduleId: string,
  now = Date.now()
): Promise<ModuleContentStatus> {
  const status = await calculateModuleStatus(moduleId, now);

  await Module.updateOne(
    { _id: moduleId, ...availableModuleReservationFilter(now) },
    { $set: { contentStatus: status } }
  );

  return status;
}

/**
 * Ends a module reservation conditional on its reservationId and writes the
 * recalculated contentStatus atomically. Nothing without the matching id can
 * clear the reservation.
 */
export async function finishModuleReservation(
  moduleId: string,
  reservationId: string,
  now = Date.now()
): Promise<ModuleContentStatus> {
  const status = await calculateModuleStatus(moduleId, now);

  await Module.updateOne(
    { _id: moduleId, generationReservationId: reservationId },
    {
      $set: { contentStatus: status },
      $unset: {
        generationReservationId: 1,
        generationReservationExpiresAt: 1,
      },
    }
  );

  return status;
}

/**
 * Releases a module reservation conditional on its reservationId (used on
 * failed enqueue, rate-limit block, or final job failure).
 */
export async function releaseModuleReservation(
  moduleId: string,
  reservationId: string,
  fallbackStatus?: ModuleContentStatus
): Promise<void> {
  // A failing status query must not leave the reservation behind.
  const status =
    fallbackStatus ??
    (await calculateModuleStatus(moduleId).catch(() => undefined));

  await Module.updateOne(
    { _id: moduleId, generationReservationId: reservationId },
    {
      ...(status ? { $set: { contentStatus: status } } : {}),
      $unset: {
        generationReservationId: 1,
        generationReservationExpiresAt: 1,
      },
    }
  );
}

/**
 * Updates module status to completed only if no incomplete text lessons remain
 * and the module is not currently held by an active reservation.
 */
export async function markModuleCompletedIfReady(
  moduleId: string,
  now = Date.now()
): Promise<boolean> {
  const leaseCutoff = new Date(now - LESSON_GENERATION_LEASE_MS);
  const incompleteCount = await Lesson.countDocuments({
    module: moduleId,
    $or: [
      {
        generationStatus: "generating",
        $or: [{ updatedAt: { $gt: leaseCutoff } }, { updatedAt: null }],
      },
      {
        contentType: { $nin: ["video", "file"] },
        content: { $not: /\S/ },
        videoUrl: { $not: /\S/ },
      },
    ],
  });

  if (incompleteCount === 0) {
    await Module.updateOne(
      { _id: moduleId, ...availableModuleReservationFilter(now) },
      { $set: { contentStatus: "completed" } }
    );
    return true;
  }

  return false;
}
