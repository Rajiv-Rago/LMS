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
  MODULE_GENERATION_LEASE_MS,
  availableModuleGenerationFilter,
  pendingLessonGenerationFilter,
} from "@/lib/utils/lessonGeneration";
import {
  calculateModuleStatus,
  recalculateModuleStatus,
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

    // Find eligible modules: skeleton, failed, or crashed generating reservations past lease
    const now = Date.now();
    const moduleLeaseCutoff = new Date(now - MODULE_GENERATION_LEASE_MS);
    const eligibleModules = await Module.find({
      course: courseId,
      $or: [
        { contentStatus: { $in: ["skeleton", "failed"] } },
        { contentStatus: "generating", updatedAt: { $lte: moduleLeaseCutoff } },
      ],
    }).sort({ order: 1 });

    if (eligibleModules.length === 0) {
      const activeGeneratingModules = await Module.countDocuments({
        course: courseId,
        contentStatus: "generating",
        $or: [
          { updatedAt: { $gt: moduleLeaseCutoff } },
          { updatedAt: null },
        ],
      });
      if (activeGeneratingModules > 0) {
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

    // Count only lessons that will actually be generated across eligible modules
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

    if (totalLessonCount > 0 && candidateModules.length === 0) {
      await Promise.all(
        eligibleModules.map((m) => recalculateModuleStatus(m._id.toString()))
      );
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

    // Atomically reserve each candidate module BEFORE charging credits so
    // concurrent requests cannot double-charge. Charge ONLY for reserved modules.
    const reserveTimestamp = new Date();
    const reservedModules: Array<{
      mod: (typeof candidateModules)[number];
      previousStatus?: ModuleContentStatus;
      pendingCount: number;
    }> = [];

    for (const mod of candidateModules) {
      const previousModule = await Module.findOneAndUpdate(
        {
          _id: mod._id,
          course: courseId,
          ...availableModuleGenerationFilter(reserveTimestamp.getTime()),
        },
        {
          $set: {
            contentStatus: "generating",
            updatedAt: reserveTimestamp,
          },
        },
        { new: false, timestamps: false }
      );

      if (!previousModule) continue;

      const pendingCount = await Lesson.countDocuments({
        module: mod._id,
        ...pendingLessonGenerationFilter(reserveTimestamp.getTime()),
      });

      if (pendingCount === 0) {
        const restoreStatus =
          previousModule.contentStatus &&
          previousModule.contentStatus !== "generating"
            ? previousModule.contentStatus
            : await calculateModuleStatus(mod._id.toString());
        await Module.updateOne(
          {
            _id: mod._id,
            contentStatus: "generating",
            updatedAt: reserveTimestamp,
          },
          { $set: { contentStatus: restoreStatus } }
        );
        await recalculateModuleStatus(mod._id.toString());
        continue;
      }

      reservedModules.push({
        mod,
        previousStatus:
          previousModule.contentStatus &&
          previousModule.contentStatus !== "generating"
            ? previousModule.contentStatus
            : undefined,
        pendingCount,
      });
    }

    if (reservedModules.length === 0) {
      return NextResponse.json(
        { error: "Course modules are already being generated" },
        { status: 409 }
      );
    }

    const releaseReserved = async (entries: typeof reservedModules) => {
      await Promise.all(
        entries.map(async (entry) => {
          const restoreStatus =
            entry.previousStatus ??
            (await calculateModuleStatus(entry.mod._id.toString()));
          await Module.updateOne(
            {
              _id: entry.mod._id,
              contentStatus: "generating",
              updatedAt: reserveTimestamp,
            },
            { $set: { contentStatus: restoreStatus } }
          );
        })
      );
    };

    const creditCost = reservedModules.reduce(
      (sum, entry) => sum + entry.pendingCount,
      0
    );
    const subTier =
      user.role === "admin" ? ("admin" as const) : user.subscriptionTier;

    // Rate limit check — costs 1 credit per pending lesson in reserved modules
    const rateCheck = await enforceAIRateLimit(
      user.userId,
      subTier,
      "credits",
      creditCost
    );
    if (rateCheck.blocked) {
      await releaseReserved(reservedModules).catch(() => {});
      return rateCheck.response;
    }

    if (modulesToSync.length > 0) {
      await Promise.all(
        modulesToSync.map((m) => recalculateModuleStatus(m._id.toString()))
      );
    }

    // Enqueue a job for each reserved module; if enqueueing fails partway,
    // release unqueued reservations and refund their credits.
    const jobs: Array<{ moduleId: string; moduleTitle: string; jobId: string }> =
      [];
    for (let i = 0; i < reservedModules.length; i++) {
      const entry = reservedModules[i];
      try {
        const jobId = await enqueueJob({
          type: "ai.generate-module-content",
          data: {
            courseId,
            moduleId: entry.mod._id.toString(),
            tier: reqTier,
            provider: reqProvider,
            model: reqModel,
            reservationTimestamp: reserveTimestamp.toISOString(),
          },
          userId: user.userId,
        });

        jobs.push({
          moduleId: entry.mod._id.toString(),
          moduleTitle: entry.mod.title,
          jobId,
        });
      } catch (enqueueError) {
        const unqueued = reservedModules.slice(i);
        const refundCost = unqueued.reduce((sum, u) => sum + u.pendingCount, 0);
        await releaseReserved(unqueued).catch(() => {});
        if (refundCost > 0 && typeof refundAIRateLimit === "function") {
          await refundAIRateLimit(
            user.userId,
            subTier,
            "credits",
            refundCost,
            rateCheck.result.dateKey
          ).catch((refundErr) =>
            captureException(refundErr, {
              operation: "Refund credits after generate-all enqueue failure",
            })
          );
        }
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
  } catch (error) {
    captureException(error, { operation: "Generate all modules content error" });
    return NextResponse.json(
      { error: "Something went wrong. Please try again later." },
      { status: 500 }
    );
  }
}
