import { enqueueJob, type EnqueueOptions } from "./index";
import { refundAIRateLimit, type RateLimitResult } from "@/lib/ai/rateLimit";
import type { SubscriptionTier } from "@/lib/auth/types";
import { captureException } from "@/lib/logger";

/**
 * Queues a job whose credits have just been charged, and returns the credits
 * if it could not be queued.
 */
export async function enqueueChargedJob(
  options: EnqueueOptions,
  tier: SubscriptionTier,
  charge: Pick<RateLimitResult, "cost" | "dateKey">
): Promise<string> {
  try {
    return await enqueueJob(options);
  } catch (error) {
    await refundAIRateLimit(
      options.userId,
      tier,
      "credits",
      charge.cost,
      charge.dateKey
    ).catch((refundError) =>
      captureException(refundError, {
        operation: "Refund credits after enqueue failure",
      })
    );
    throw error;
  }
}
