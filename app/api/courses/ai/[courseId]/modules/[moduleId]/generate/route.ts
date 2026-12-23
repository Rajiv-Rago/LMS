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
import { enforceAIRateLimit, addRateLimitHeaders } from "@/lib/ai/rateLimit";
import { captureException } from "@/lib/logger";
import {
  LESSON_GENERATION_LEASE_MS,
  pendingLessonGenerationFilter,
} from "@/lib/utils/lessonGeneration";
import { recalculateModuleStatus } from "@/lib/utils/moduleStatusUpdater";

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

    // Determine which lessons will actually be generated (consistent with the worker)
    const now = Date.now();
    const leaseCutoff = new Date(now - LESSON_GENERATION_LEASE_MS);
    const [totalLessonCount, pendingLessonCount, activeGeneratingCount] =
      await Promise.all([
        Lesson.countDocuments({ module: moduleId }),
        Lesson.countDocuments({
          module: moduleId,
          ...pendingLessonGenerationFilter(now),
        }),
        Lesson.countDocuments({
          module: moduleId,
          generationStatus: "generating",
          $or: [{ updatedAt: { $gt: leaseCutoff } }, { updatedAt: null }],
        }),
      ]);

    if (totalLessonCount > 0 && pendingLessonCount === 0) {
      if (activeGeneratingCount > 0) {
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

    // Fail fast: verify provider before charging credits
    const { tier: reqTier, provider: reqProvider, model: reqModel } = validation.data;
    const userPreferences = (reqTier || reqProvider) ? undefined : await getUserAIPreferences(user.userId);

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
      captureException(new Error(`Provider not configured: ${requestedProvider}`), {
        operation: "resolve-provider",
      });
      return NextResponse.json(
        { error: "AI service is temporarily unavailable. Please try again later." },
        { status: 503 }
      );
    }

    if (pendingLessonCount === 0) {
      return NextResponse.json({
        message: "No lessons to generate in this module",
        alreadyCompleted: false,
        pendingLessons: 0,
      });
    }

    // Rate limit check — costs 1 credit per lesson that will be generated
    const subTier = user.role === "admin" ? "admin" as const : user.subscriptionTier;
    const rateCheck = await enforceAIRateLimit(
      user.userId,
      subTier,
      "credits",
      pendingLessonCount
    );
    if (rateCheck.blocked) return rateCheck.response;

    const jobId = await enqueueJob({
      type: "ai.generate-module-content",
      data: {
        courseId,
        moduleId,
        tier: reqTier,
        provider: reqProvider,
        model: reqModel,
      },
      userId: user.userId,
    });

    const jsonResponse = NextResponse.json({ jobId }, { status: 202 });
    addRateLimitHeaders(jsonResponse, rateCheck.result);
    return jsonResponse;
  } catch (error) {
    captureException(error, { operation: "Generate module content error" });
    return NextResponse.json(
      { error: "Something went wrong. Please try again later." },
      { status: 500 }
    );
  }
}
