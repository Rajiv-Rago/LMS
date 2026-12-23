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
  LESSON_GENERATION_LEASE_MS,
  MODULE_RESERVATION_TTL_MS,
  RESOURCE_REFRESH_LEASE_MS,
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
  { params }: { params: Promise<{ courseId: string; moduleId: string }> }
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

    const { courseId, moduleId } = await params;

    if (
      !mongoose.Types.ObjectId.isValid(courseId) ||
      !mongoose.Types.ObjectId.isValid(moduleId)
    ) {
      return NextResponse.json({ error: "Invalid ID" }, { status: 400 });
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

    const courseModule = await Module.findOne({
      _id: moduleId,
      course: courseId,
    });

    if (!courseModule) {
      return NextResponse.json({ error: "Module not found" }, { status: 404 });
    }

    // Determine which lessons will actually be generated (shared bulk rule)
    const now = Date.now();
    const lessonLeaseCutoff = new Date(now - LESSON_GENERATION_LEASE_MS);
    const resourceLeaseCutoff = new Date(now - RESOURCE_REFRESH_LEASE_MS);
    const [totalLessonCount, initialPendingCount, busyLessonCount] =
      await Promise.all([
        Lesson.countDocuments({ module: moduleId }),
        Lesson.countDocuments({
          module: moduleId,
          ...pendingLessonGenerationFilter(now),
        }),
        Lesson.countDocuments({
          module: moduleId,
          $or: [
            {
              generationStatus: "generating",
              $or: [
                { updatedAt: { $gt: lessonLeaseCutoff } },
                { updatedAt: null },
              ],
            },
            {
              contentType: { $nin: ["video", "file"] },
              content: { $not: /\S/ },
              videoUrl: { $not: /\S/ },
              resourceRefreshStartedAt: { $gt: resourceLeaseCutoff },
            },
          ],
        }),
      ]);

    if (totalLessonCount > 0 && initialPendingCount === 0) {
      if (busyLessonCount > 0) {
        return NextResponse.json(
          { error: "Module lessons are already being generated" },
          { status: 409 }
        );
      }

      if (courseModule.contentStatus !== "completed") {
        await recalculateModuleStatus(moduleId);
      }

      return NextResponse.json({
        message: "All lessons in this module are already completed",
        alreadyCompleted: true,
        pendingLessons: 0,
      });
    }

    // Fail fast: verify provider before reserving or charging credits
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

    if (initialPendingCount === 0) {
      return NextResponse.json({
        message: "No lessons to generate in this module",
        alreadyCompleted: false,
        pendingLessons: 0,
      });
    }

    // Atomically reserve the module using a dedicated reservation id and 30-min
    // expiry BEFORE charging credits so two simultaneous requests cannot double-charge.
    const reservationId = crypto.randomUUID();
    const reserveNow = Date.now();
    const previousModule = await Module.findOneAndUpdate(
      {
        _id: moduleId,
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
    ).catch(async (reserveError) => {
      // The write may have applied even though it reported an error
      await releaseModuleReservation(moduleId, reservationId).catch(() => {});
      throw reserveError;
    });

    if (!previousModule) {
      return NextResponse.json(
        { error: "Module is already being generated" },
        { status: 409 }
      );
    }

    const previousStatus: ModuleContentStatus | undefined =
      previousModule.contentStatus && previousModule.contentStatus !== "generating"
        ? previousModule.contentStatus
        : undefined;

    // Track reserved, charged, and enqueued separately so every exit path
    // releases unqueued reservations and refunds unqueued credits exactly once.
    let chargedCredits = 0;
    let chargedDateKey: string | undefined;
    let enqueued = false;
    let refunded = false;
    const subTier =
      user.role === "admin" ? ("admin" as const) : user.subscriptionTier;

    const releaseIfNotEnqueued = async () => {
      if (enqueued) return;
      await releaseModuleReservation(moduleId, reservationId, previousStatus).catch(
        (releaseErr) =>
          captureException(releaseErr, {
            operation: "Release module reservation",
            moduleId,
          })
      );
    };

    const refundOnceIfNotEnqueued = async () => {
      if (enqueued || refunded || chargedCredits <= 0) return;
      refunded = true;
      await refundAIRateLimit(
        user.userId,
        subTier,
        "credits",
        chargedCredits,
        chargedDateKey
      ).catch((refundErr) =>
        captureException(refundErr, {
          operation: "Refund credits after module enqueue failure",
        })
      );
    };

    try {
      // Re-count pending lessons while holding the reservation
      const pendingLessonCount = await Lesson.countDocuments({
        module: moduleId,
        ...pendingLessonGenerationFilter(Date.now()),
      });

      if (pendingLessonCount === 0) {
        await releaseModuleReservation(moduleId, reservationId);
        return NextResponse.json({
          message: "All lessons in this module are already completed",
          alreadyCompleted: true,
          pendingLessons: 0,
        });
      }

      // Rate limit check — costs 1 credit per pending lesson in the reserved module
      const rateCheck = await enforceAIRateLimit(
        user.userId,
        subTier,
        "credits",
        pendingLessonCount
      );
      if (rateCheck.blocked) {
        await releaseIfNotEnqueued();
        return rateCheck.response;
      }

      chargedCredits = pendingLessonCount;
      chargedDateKey = rateCheck.result.dateKey;

      const jobId = await enqueueJob({
        type: "ai.generate-module-content",
        data: {
          courseId,
          moduleId,
          tier: reqTier,
          provider: reqProvider,
          model: reqModel,
          reservationId,
        },
        userId: user.userId,
      });

      // Once enqueueJob returns, nothing may release this reservation or refund these credits.
      enqueued = true;

      const jsonResponse = NextResponse.json({ jobId }, { status: 202 });
      addRateLimitHeaders(jsonResponse, rateCheck.result);
      return jsonResponse;
    } catch (err) {
      await releaseIfNotEnqueued();
      await refundOnceIfNotEnqueued();
      throw err;
    }
  } catch (error) {
    captureException(error, { operation: "Generate module content error" });
    return NextResponse.json(
      { error: "Something went wrong. Please try again later." },
      { status: 500 }
    );
  }
}
