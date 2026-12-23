const TRASH_CLEANUP_INTERVAL_MS = 3_600_000;

let trashCleanupStarted = false;

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  // Fail at startup, not on the first request, when configuration is invalid
  await import("./lib/env");

  if (process.env.QUEUE_ENABLED === "true") {
    const { startWorker } = await import("./lib/queue/worker");
    await startWorker();
  }

  if (process.env.COURSE_TRASH_AUTO_PURGE === "true") {
    if (trashCleanupStarted) return;
    trashCleanupStarted = true;

    const { dbConnect } = await import("./lib/db");
    const { purgeExpiredCourses } = await import("./lib/courseTrash");
    const { captureException } = await import("./lib/logger");

    async function cleanTrash() {
      try {
        await dbConnect();
        await purgeExpiredCourses();
      } catch (error) {
        captureException(error, { operation: "Course trash cleanup error" });
      } finally {
        const timer = setTimeout(cleanTrash, TRASH_CLEANUP_INTERVAL_MS);
        timer.unref?.();
      }
    }

    void cleanTrash();
  }
}
