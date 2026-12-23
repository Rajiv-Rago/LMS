export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  // Fail at startup, not on the first request, when configuration is invalid
  await import("./lib/env");

  if (process.env.QUEUE_ENABLED === "true") {
    const { startWorker } = await import("./lib/queue/worker");
    await startWorker();
  }
}
