import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import mongoose from "mongoose";
import { dbConnect } from "@/lib/db";
import { Course, Module, Lesson } from "@/lib/models";
import { authenticate, requireCsrf, requireVerifiedEmail } from "@/lib/auth";
import { AIProviderName, AITier } from "@/lib/ai/types";
import { resolveProvider } from "@/lib/ai/utils/providerResolver";
import { getUserAIPreferences } from "@/lib/ai/utils/userPreferences";
import { generateContentSchema } from "@/lib/validation/aiSchemas";
import { enqueueJob } from "@/lib/queue";
import {
  enforceAIRateLimit,
  addRateLimitHeaders,
  refundAIRateLimit,
} from "@/lib/ai/rateLimit";
import { captureException } from "@/lib/logger";
import {
  MODULE_RESERVATION_TTL_MS,
  availableModuleReservationFilter,
  pendingLessonGenerationFilter,
} from "@/lib/utils/lessonGeneration";
import {
  recalculateModuleStatus,
  releaseModuleReservation,
  type ModuleContentStatus,
} from "@/lib/utils/moduleStatusUpdater";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ courseId: string }> }
) {
  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const verifyError = requireVerifiedEmail(user);
    if (verifyError) return verifyError;

    const { courseId } = await params;

    if (!mongoose.Types.ObjectId.isValid(courseId)) {
      return NextResponse.json({ error: "Invalid course ID" }, { status: 400 });
    }

    const body = await request.json();
    const validation = generateContentSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0].message },
        { status: 400 }
      );
    }

    await dbConnect();

    const course = await Course.findOne({
      _id: courseId,
      owner: user.userId,
    });

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    if (course.syllabusStatus !== "completed") {
      return NextResponse.json(
        { error: "Syllabus generation must be completed first" },
        { status: 400 }
      );
    }

    // Find eligible modules: not actively reserved and either skeleton/failed
    // or a generating module whose reservation has expired.
    const now = Date.now();
    const eligibleModules = await Module.find({
      course: courseId,
      contentStatus: { $in: ["skeleton", "failed", "generating"] },
      ...availableModuleReservationFilter(now),
    }).sort({ order: 1 });

    if (eligibleModules.length === 0) {
      const activelyReservedCount = await Module.countDocuments({
        course: courseId,
        generationReservationId: { $ne: null },
        generationReservationExpiresAt: { $gt: new Date(now) },
      });
      if (activelyReservedCount > 0) {
        return NextResponse.json(
          { error: "Course modules are already being generated" },
          { status: 409 }
        );
      }

      return NextResponse.json({
        jobs: [],
        message: "All modules already completed or generating",
      });
    }

    // Count pending lessons across eligible modules using the shared bulk rule
    const eligibleModuleIds = eligibleModules.map((m) => m._id);
    const [totalLessonCount, pendingLessons] = await Promise.all([
      Lesson.countDocuments({ module: { $in: eligibleModuleIds } }),
      Lesson.find(
        {
          module: { $in: eligibleModuleIds },
          ...pendingLessonGenerationFilter(now),
        },
        { module: 1 }
      ).lean(),
    ]);

    const pendingModuleIds = new Set(
      pendingLessons.map((l) => l.module.toString())
    );
    const candidateModules = eligibleModules.filter((m) =>
      pendingModuleIds.has(m._id.toString())
    );
    const modulesToSync = eligibleModules.filter(
      (m) => !pendingModuleIds.has(m._id.toString())
    );

    // Sync any stale eligible modules BEFORE reserving or charging credits
    if (totalLessonCount > 0 && modulesToSync.length > 0) {
      await Promise.all(
        modulesToSync.map((m) => recalculateModuleStatus(m._id.toString()))
      );
    }

    if (totalLessonCount > 0 && candidateModules.length === 0) {
      return NextResponse.json({
        jobs: [],
        message: "All modules already completed or generating",
      });
    }

    // Fail fast: verify provider before reserving modules or charging credits
    const {
      tier: reqTier,
      provider: reqProvider,
      model: reqModel,
    } = validation.data;
    const userPreferences =
      reqTier || reqProvider
        ? undefined
        : await getUserAIPreferences(user.userId);

    const resolved = resolveProvider({
      requestProvider: reqProvider as AIProviderName,
      requestModel: reqModel,
      requestTier: reqTier as AITier,
      coursePreferences: course.aiPreferences,
      userPreferences,
    });

    if (!resolved) {
      const requestedProvider =
        reqProvider ||
        course.aiPreferences?.defaultProvider ||
        process.env.AI_PROVIDER ||
        "openai";
      captureException(
        new Error(`Provider not configured: ${requestedProvider}`),
        {
          operation: "resolve-provider",
        }
      );
      return NextResponse.json(
        {
          error:
            "AI service is temporarily unavailable. Please try again later.",
        },
        { status: 503 }
      );
    }

    if (candidateModules.length === 0) {
      return NextResponse.json({
        jobs: [],
        message: "No lessons to generate",
      });
    }

    // Track reserved, charged, and enqueued separately so EVERY exit path
    // (including exceptions in the reservation loop, rate check, or enqueueing)
    // releases unqueued reservations and refunds unqueued credits once.
    interface ReservedEntry {
      mod: (typeof candidateModules)[number];
      reservationId: string;
      previousStatus?: ModuleContentStatus;
      pendingCount: number;
      enqueued: boolean;
    }

    const reserved: ReservedEntry[] = [];
    let chargedCredits = 0;
    let chargedDateKey: string | undefined;
    let refunded = false;
    const subTier =
      user.role === "admin" ? ("admin" as const) : user.subscriptionTier;

    const releaseUnqueuedReservations = async () => {
      const unqueued = reserved.filter((entry) => !entry.enqueued);
      await Promise.all(
        unqueued.map((entry) =>
          releaseModuleReservation(
            entry.mod._id.toString(),
            entry.reservationId,
            entry.previousStatus
          ).catch((releaseErr) =>
            captureException(releaseErr, {
              operation: "Release unqueued generate-all module reservation",
              moduleId: entry.mod._id.toString(),
            })
          )
        )
      );
    };

    const refundUnqueuedCreditsOnce = async () => {
      if (refunded || chargedCredits <= 0) return;
      const enqueuedCredits = reserved
        .filter((entry) => entry.enqueued)
        .reduce((sum, entry) => sum + entry.pendingCount, 0);
      const toRefund = chargedCredits - enqueuedCredits;
      if (toRefund <= 0) return;
      refunded = true;
      await refundAIRateLimit(
        user.userId,
        subTier,
        "credits",
        toRefund,
        chargedDateKey
      ).catch((refundErr) =>
        captureException(refundErr, {
          operation: "Refund unqueued generate-all credits",
        })
      );
    };

    try {
      for (const mod of candidateModules) {
        const reservationId = crypto.randomUUID();
        const reserveNow = Date.now();
        const entry: ReservedEntry = {
          mod,
          reservationId,
          pendingCount: 0,
          enqueued: false,
        };
        // Record before writing, so a write that applies but then throws is
        // still released. Releasing is conditional on the id, so it is safe.
        reserved.push(entry);

        const previousModule = await Module.findOneAndUpdate(
          {
            _id: mod._id,
            course: courseId,
            ...availableModuleReservationFilter(reserveNow),
          },
          {
            $set: {
              generationReservationId: reservationId,
              generationReservationExpiresAt: new Date(
                reserveNow + MODULE_RESERVATION_TTL_MS
              ),
              contentStatus: "generating",
            },
          },
          { new: false }
        );

        if (!previousModule) {
          reserved.pop();
          continue;
        }

        if (
          previousModule.contentStatus &&
          previousModule.contentStatus !== "generating"
        ) {
          entry.previousStatus = previousModule.contentStatus;
        }

        const pendingCount = await Lesson.countDocuments({
          module: mod._id,
          ...pendingLessonGenerationFilter(Date.now()),
        });

        if (pendingCount === 0) {
          // Pop only after the release succeeded, so a failure is retried below.
          await releaseModuleReservation(mod._id.toString(), reservationId);
          reserved.pop();
          continue;
        }

        entry.pendingCount = pendingCount;
      }

      if (reserved.length === 0) {
        return NextResponse.json(
          { error: "Course modules are already being generated" },
          { status: 409 }
        );
      }

      const creditCost = reserved.reduce(
        (sum, entry) => sum + entry.pendingCount,
        0
      );

      // Rate limit check — costs 1 credit per pending lesson in reserved modules
      const rateCheck = await enforceAIRateLimit(
        user.userId,
        subTier,
        "credits",
        creditCost
      );
      if (rateCheck.blocked) {
        await releaseUnqueuedReservations();
        return rateCheck.response;
      }

      chargedCredits = creditCost;
      chargedDateKey = rateCheck.result.dateKey;

      const jobs: Array<{
        moduleId: string;
        moduleTitle: string;
        jobId: string;
      }> = [];

      for (const entry of reserved) {
        try {
          const jobId = await enqueueJob({
            type: "ai.generate-module-content",
            data: {
              courseId,
              moduleId: entry.mod._id.toString(),
              tier: reqTier,
              provider: reqProvider,
              model: reqModel,
              reservationId: entry.reservationId,
            },
            userId: user.userId,
          });

          // Once enqueueJob returns, this module's reservation and credits are committed.
          entry.enqueued = true;
          jobs.push({
            moduleId: entry.mod._id.toString(),
            moduleTitle: entry.mod.title,
            jobId,
          });
        } catch (enqueueError) {
          // On ambiguous enqueue throw, prefer releasing unqueued reservations
          // and refunding their credits over locking modules or double-charging.
          await releaseUnqueuedReservations();
          await refundUnqueuedCreditsOnce();
          if (jobs.length === 0) {
            throw enqueueError;
          }
          captureException(enqueueError, {
            operation: "Partial generate-all enqueue failure",
          });
          break;
        }
      }

      const jsonResponse = NextResponse.json({ jobs }, { status: 202 });
      addRateLimitHeaders(jsonResponse, rateCheck.result);
      return jsonResponse;
    } catch (err) {
      await releaseUnqueuedReservations();
      await refundUnqueuedCreditsOnce();
      throw err;
    }
  } catch (error) {
    captureException(error, { operation: "Generate all modules content error" });
    return NextResponse.json(
      { error: "Something went wrong. Please try again later." },
      { status: 500 }
    );
  }
}
