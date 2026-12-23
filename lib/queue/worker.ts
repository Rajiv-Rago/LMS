import crypto from "node:crypto";
import { dbConnect } from "@/lib/db";
import Job from "@/lib/models/Job";
import { getHandler, handlersReady } from "./handlers";
import { captureException } from "@/lib/logger";
import { releaseModuleReservation } from "@/lib/utils/moduleStatusUpdater";

const POLL_INTERVAL_MS = 2000;
const MAX_CONCURRENT = 2;
export const STALE_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
export const HEARTBEAT_INTERVAL_MS = 60 * 1000; // 60 seconds
const RETRY_DELAYS = [2000, 4000, 8000]; // exponential backoff

let running = false;
let activeJobs = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;

async function releaseJobReservationOnFinalFailure(
  jobType: string,
  jobData: Record<string, unknown> | undefined
): Promise<void> {
  if (jobType !== "ai.generate-module-content" || !jobData) return;
  const moduleId = jobData.moduleId;
  const reservationId = jobData.reservationId;
  if (typeof moduleId === "string" && typeof reservationId === "string") {
    await releaseModuleReservation(moduleId, reservationId).catch((err) => {
      captureException(err, {
        operation: "Release module reservation on final job failure",
        moduleId,
      });
    });
  }
}

/**
 * Resets stale processing jobs whose heartbeat has gone stale, falling back
 * to startedAt for older jobs created before heartbeatAt existed.
 */
export async function resetStaleJobs(now = Date.now()): Promise<void> {
  const staleCutoff = new Date(now - STALE_THRESHOLD_MS);
  await Job.updateMany(
    {
      status: "processing",
      $or: [
        { heartbeatAt: { $lt: staleCutoff } },
        { heartbeatAt: null, startedAt: { $lt: staleCutoff } },
      ],
    },
    {
      $set: {
        status: "pending",
        startedAt: null,
        heartbeatAt: null,
        claimToken: null,
      },
    }
  );
}

/**
 * Processes a job already claimed with `claimToken`. Renews `heartbeatAt`
 * periodically while running and makes every terminal/retry state write
 * conditional on `claimToken` so a worker that lost ownership cannot mutate
 * the job.
 */
export async function processClaimedJob(
  jobId: string,
  claimToken: string,
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS
): Promise<void> {
  activeJobs++;
  const claimFilter = { _id: jobId, status: "processing" as const, claimToken };
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  try {
    const job = await Job.findOne(claimFilter);
    if (!job) return;

    const handler = getHandler(job.type);
    if (!handler) {
      const updated = await Job.updateOne(claimFilter, {
        $set: {
          status: "failed",
          error: `No handler registered for job type: ${job.type}`,
          completedAt: new Date(),
          claimToken: null,
          heartbeatAt: null,
        },
      });
      if (updated.matchedCount > 0) {
        await releaseJobReservationOnFinalFailure(
          job.type,
          job.data as Record<string, unknown> | undefined
        );
      }
      return;
    }

    heartbeatTimer = setInterval(() => {
      void Job.updateOne(claimFilter, {
        $set: { heartbeatAt: new Date() },
      }).catch((err) => {
        captureException(err, { operation: "Worker heartbeat error", jobId });
      });
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();

    const jobData = (job.data as Record<string, unknown>) || {};

    try {
      const result = await handler({
        ...jobData,
        userId: job.userId.toString(),
        jobId: job._id.toString(),
      });
      await Job.updateOne(claimFilter, {
        $set: {
          status: "completed",
          result,
          completedAt: new Date(),
          claimToken: null,
          heartbeatAt: null,
        },
      });
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      const nextAttempts = job.attempts + 1;
      const isFinalFailure = nextAttempts >= job.maxAttempts;

      if (isFinalFailure) {
        const updated = await Job.updateOne(claimFilter, {
          $set: {
            status: "failed",
            attempts: nextAttempts,
            error: errorMessage,
            completedAt: new Date(),
            claimToken: null,
            heartbeatAt: null,
          },
        });
        if (updated.matchedCount > 0) {
          await releaseJobReservationOnFinalFailure(job.type, jobData);
        }
      } else {
        const updated = await Job.updateOne(claimFilter, {
          $set: {
            status: "pending",
            attempts: nextAttempts,
            error: errorMessage,
            startedAt: null,
            heartbeatAt: null,
            claimToken: null,
          },
        });
        if (updated.matchedCount > 0) {
          // Wait before this worker slot frees up to pace retries
          const delay = RETRY_DELAYS[nextAttempts - 1] || 8000;
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }

      captureException(error, {
        operation: "Job processing error",
        jobId: job._id.toString(),
        jobType: job.type,
        attempt: nextAttempts,
      });
    }
  } finally {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
    }
    activeJobs--;
  }
}

async function poll(): Promise<void> {
  if (!running || activeJobs >= MAX_CONCURRENT) return;

  try {
    await dbConnect();

    await resetStaleJobs();

    // Claim a pending job atomically with a unique ownership token and heartbeat
    const slotsAvailable = MAX_CONCURRENT - activeJobs;
    for (let i = 0; i < slotsAvailable; i++) {
      const claimToken = crypto.randomUUID();
      const claimNow = new Date();
      const job = await Job.findOneAndUpdate(
        { status: "pending" },
        {
          $set: {
            status: "processing",
            startedAt: claimNow,
            heartbeatAt: claimNow,
            claimToken,
          },
        },
        { sort: { createdAt: 1 }, returnDocument: "after" }
      );

      if (job) {
        // Fire and forget — processClaimedJob manages its own lifecycle
        processClaimedJob(job._id.toString(), claimToken).catch((err) => {
          captureException(err, { operation: "Worker processJob error" });
        });
      } else {
        break; // No more pending jobs
      }
    }
  } catch (error) {
    captureException(error, { operation: "Worker poll error" });
  }
}

export async function startWorker(): Promise<void> {
  if (running) return;
  running = true;

  // Ensure handlers are loaded
  await handlersReady;

  console.log("[Queue Worker] Started, polling every", POLL_INTERVAL_MS, "ms");
  pollTimer = setInterval(poll, POLL_INTERVAL_MS);

  // Run first poll immediately
  poll().catch(() => {});
}

export function stopWorker(): void {
  running = false;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  console.log("[Queue Worker] Stopped");
}
