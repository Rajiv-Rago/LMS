import { NextRequest, NextResponse } from "next/server";
import { after } from "next/server";
import mongoose from "mongoose";
import { dbConnect } from "@/lib/db";
import { Course, Module, Lesson } from "@/lib/models";
import { authenticate, requireCsrf, requireVerifiedEmail } from "@/lib/auth";
import { getCoursePermissions } from "@/lib/auth/coursePermissions";
import { AIProviderName, AITier } from "@/lib/ai/types";
import { resolveProvider } from "@/lib/ai/utils/providerResolver";
import { getUserAIPreferences } from "@/lib/ai/utils/userPreferences";
import { generateContentSchema } from "@/lib/validation/aiSchemas";
import { LessonContentGeneratorService } from "@/lib/ai/services/lessonContentGenerator";
import { extractTargetLevel, extractComplexity } from "@/lib/ai/utils/promptUtils";
import { enforceAIRateLimit, refundAIRateLimit } from "@/lib/ai/rateLimit";
import { logAIGeneration } from "@/lib/utils/aiGenerationLogger";
import { recalculateModuleStatus } from "@/lib/utils/moduleStatusUpdater";
import { captureException } from "@/lib/logger";
import { getCorrelationId, CORRELATION_HEADER } from "@/lib/telemetry/correlationId";
import { ErrorCodes } from "@/lib/telemetry/errorCodes";
import { AIProviderError } from "@/lib/ai/errors";
import {
  LESSON_STREAM_TIMEOUT_MS,
  availableLessonClaimFilter,
  isAuthoredLesson,
  isLessonPendingGeneration,
  validateGeneratedLessonContent,
  wasLessonPreviouslyCompleted,
} from "@/lib/utils/lessonGeneration";

export const maxDuration = 120;

const MAX_SUMMARY_LENGTH = 2000;

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ courseId: string; lessonId: string }> }
) {
  const correlationId = getCorrelationId(request);

  try {
    const csrfError = requireCsrf(request);
    if (csrfError) return csrfError;

    const user = await authenticate(request);

    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const verifyError = requireVerifiedEmail(user);
    if (verifyError) return verifyError;

    const { courseId, lessonId } = await params;

    if (
      !mongoose.Types.ObjectId.isValid(courseId) ||
      !mongoose.Types.ObjectId.isValid(lessonId)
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

    const course = await Course.findById(courseId);

    if (!course) {
      return NextResponse.json({ error: "Course not found" }, { status: 404 });
    }

    const perms = await getCoursePermissions(course, user);
    if (!perms.canEdit) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    if (course.syllabusStatus !== "completed") {
      return NextResponse.json(
        { error: "Syllabus generation must be completed first" },
        { status: 400 }
      );
    }

    const lesson = await Lesson.findById(lessonId);

    if (!lesson) {
      return NextResponse.json({ error: "Lesson not found" }, { status: 404 });
    }

    const courseModule = await Module.findOne({
      _id: lesson.module,
      course: courseId,
    });

    if (!courseModule) {
      return NextResponse.json(
        { error: "Lesson does not belong to this course" },
        { status: 404 }
      );
    }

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
        correlationId,
      });
      return NextResponse.json(
        {
          error: "AI service is temporarily unavailable. Please try again later.",
          code: ErrorCodes.PROVIDER_RESOLUTION_FAILED,
          correlationId,
        },
        { status: 503 }
      );
    }

    const targetLevel = extractTargetLevel(course.syllabusPrompt);

    const previousLessons = await Lesson.find({
      module: lesson.module,
      order: { $lt: lesson.order },
      generationStatus: "completed",
    }).sort({ order: 1 });

    let previousLessonsSummary = "";
    for (const prevLesson of previousLessons) {
      if (prevLesson.keyTakeaways && prevLesson.keyTakeaways.length > 0) {
        previousLessonsSummary += `\n${prevLesson.title}: ${prevLesson.keyTakeaways.join("; ")}`;
      }
    }
    if (previousLessonsSummary.length > MAX_SUMMARY_LENGTH) {
      previousLessonsSummary = previousLessonsSummary.slice(-MAX_SUMMARY_LENGTH);
    }

    // Bulk generation writes every empty lesson in a module it has reserved, so
    // an overlapping single request is refused rather than left unpaid.
    const isReservedByBulk = () =>
      Module.exists({
        _id: courseModule._id,
        generationReservationId: { $ne: null },
        generationReservationExpiresAt: { $gt: new Date() },
      });
    const reservedByBulkResponse = () =>
      NextResponse.json(
        { error: "This lesson is already being generated with the rest of its module" },
        { status: 409 }
      );
    if (isLessonPendingGeneration(lesson) && (await isReservedByBulk())) {
      return reservedByBulkResponse();
    }

    // Atomic check-and-set to prevent concurrent generation or resource refresh.
    // Do NOT overwrite generationConfig or Undo snapshots until new content is validated and saved,
    // so failed, timed-out or aborted regenerations leave a completed or authored lesson intact.
    const claimTimestamp = new Date();
    const previousLesson = await Lesson.findOneAndUpdate(
      {
        _id: lessonId,
        ...availableLessonClaimFilter(claimTimestamp.getTime()),
      },
      {
        $set: {
          generationStatus: "generating",
          updatedAt: claimTimestamp,
        },
      },
      { new: false, timestamps: false }
    );

    if (!previousLesson) {
      return NextResponse.json(
        { error: "Lesson is already being generated" },
        { status: 409 }
      );
    }

    const wasCompleted = wasLessonPreviouslyCompleted(previousLesson);
    const wasAuthored = isAuthoredLesson(previousLesson);
    const shouldPreserveStatus = wasCompleted || wasAuthored;

    // A late/disconnected request must never overwrite a newer retry or edit.
    const claimFilter = {
      _id: lessonId,
      generationStatus: "generating" as const,
      updatedAt: claimTimestamp,
    };
    const releaseClaim = async () => {
      const update = wasCompleted
        ? { $set: { generationStatus: "completed" } }
        : wasAuthored
          ? { $unset: { generationStatus: 1 } }
          : { $set: { generationStatus: "failed" } };
      const res = await Lesson.updateOne(claimFilter, update);
      if (res.modifiedCount > 0 && !shouldPreserveStatus) {
        await recalculateModuleStatus(courseModule._id.toString()).catch(() => {});
      }
      return res;
    };

    if (request.signal.aborted) {
      await releaseClaim().catch(() => {});
      return new Response(null, { status: 499 });
    }

    // Charge only once the lesson is ours, so a rejected request costs nothing
    const undoClaim = () =>
      previousLesson.generationStatus === "skeleton"
        ? Lesson.updateOne(claimFilter, { $set: { generationStatus: "skeleton" } })
        : releaseClaim();
    const subTier = user.role === "admin" ? "admin" as const : user.subscriptionTier;
    let rateLimit;
    try {
      // Bulk generation may have reserved the module since the first check
      if (isLessonPendingGeneration(previousLesson) && (await isReservedByBulk())) {
        await undoClaim();
        return reservedByBulkResponse();
      }
      const rateCheck = await enforceAIRateLimit(user.userId, subTier, "credits");
      if (rateCheck.blocked) {
        await undoClaim();
        return rateCheck.response;
      }
      rateLimit = rateCheck.result;
    } catch (error) {
      await undoClaim().catch(() => {});
      throw error;
    }

    // Nothing has been sent to the provider yet, so a cancelled request is free
    if (request.signal.aborted) {
      await undoClaim().catch(() => {});
      await refundAIRateLimit(user.userId, subTier, "credits", 1, rateLimit.dateKey);
      return new Response(null, { status: 499 });
    }

    const encoder = new TextEncoder();
    let closed = false;
    const startTime = Date.now();

    const stream = new ReadableStream({
      async start(controller) {
        const closeController = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        const send = (event: string, data: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
          } catch {
            closed = true;
          }
        };

        const streamAbort = new AbortController();

        const onAbort = () => {
          closed = true;
          streamAbort.abort();
          void releaseClaim().catch(() => {});
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        request.signal.addEventListener("abort", onAbort, { once: true });

        // Finish cleanly before Vercel's hard runtime cutoff, which does not run
        // catch/finally handlers and would otherwise leave the lesson locked.
        const deadline = setTimeout(() => {
          void (async () => {
            send("error", {
              message: "Lesson generation timed out. Please retry.",
              isTransient: true,
              correlationId,
            });
            closed = true;
            streamAbort.abort(new Error("Lesson generation timed out"));
            await releaseClaim().catch(() => {});
            try {
              controller.close();
            } catch {
              // already closed
            }
          })();
        }, LESSON_STREAM_TIMEOUT_MS);

        let aiSucceeded = false;
        let completedSaved = false;

        try {
          const lessonService = new LessonContentGeneratorService({
            provider: resolved.provider,
            apiKey: resolved.apiKey,
            model: resolved.model,
          });

          const generator = lessonService.streamLessonContent({
            courseTitle: course.title,
            courseDescription: course.description,
            moduleTitle: courseModule.title,
            lessonTitle: lesson.title,
            lessonOutline: lesson.lessonOutline || "",
            previousLessonsSummary: previousLessonsSummary || undefined,
            targetLevel,
            courseDepth: extractComplexity(course.syllabusPrompt),
            learnerProfile: course.learnerProfile,
            feedback: validation.data.feedback || undefined,
            previousContent: validation.data.feedback ? previousLesson.content : undefined,
            tier: (reqTier as AITier) || undefined,
            signal: streamAbort.signal,
          }, course.references ?? []);

          for await (const event of generator) {
            if (closed) break;

            if (event.type === "chunk") {
              send("chunk", { text: event.text });
            } else if (event.type === "complete") {
              const validated = validateGeneratedLessonContent({
                content: event.content,
                keyTakeaways: event.keyTakeaways,
              });
              aiSucceeded = true;

              const updateFields: Record<string, unknown> = {
                content: validated.content,
                keyTakeaways: validated.keyTakeaways,
                sources: event.sources || [],
                learningResources: event.learningResources || [],
                generationStatus: "completed",
                generationConfig: { provider: resolved.provider, model: resolved.model },
              };
              if (previousLesson.content) {
                updateFields.previousContent = previousLesson.content;
                updateFields.previousKeyTakeaways = previousLesson.keyTakeaways || [];
                updateFields.previousSources = previousLesson.sources || [];
                updateFields.previousLearningResources = previousLesson.learningResources || [];
              }

              const saved = await Lesson.updateOne(
                claimFilter,
                { $set: updateFields },
                { runValidators: true }
              );
              if (!saved.matchedCount) {
                throw new Error("Lesson generation was interrupted; please retry");
              }
              completedSaved = true;

              send("done", {
                keyTakeaways: validated.keyTakeaways,
                sources: event.sources || [],
                learningResources: event.learningResources || [],
              });

              const runPostCompletion = async () => {
                try {
                  await logAIGeneration({
                    user: user.userId,
                    course: courseId,
                    module: courseModule._id.toString(),
                    lesson: lessonId,
                    generationType: "lesson_content",
                    provider: resolved.provider,
                    model: resolved.model || "default",
                    prompt: `Generate content for lesson: ${lesson.title}\nOutline: ${lesson.lessonOutline}`,
                    response: validated.content.substring(0, 5000),
                    tokenUsage: event.usage,
                    status: "completed",
                    durationMs: Date.now() - startTime,
                  });
                } catch (e) {
                  captureException(e, { operation: "log-ai-generation" });
                }

                try {
                  await recalculateModuleStatus(courseModule._id.toString());
                } catch (e) {
                  captureException(e, { operation: "recalculate-module-status" });
                }
              };

              try {
                after(runPostCompletion);
              } catch {
                await runPostCompletion();
              }
            }
          }
        } catch (error) {
          captureException(error, {
            operation: "Stream lesson generation error",
            correlationId,
          });

          try {
            await releaseClaim();
          } catch {
            // best effort
          }

          if (!aiSucceeded) {
            try {
              await logAIGeneration({
                user: user.userId,
                course: courseId,
                module: courseModule._id.toString(),
                lesson: lessonId,
                generationType: "lesson_content",
                provider: resolved.provider,
                model: resolved.model || "default",
                prompt: `Generate content for lesson: ${lesson.title}`,
                status: "failed",
                error: error instanceof Error ? error.message : "Unknown error",
                durationMs: Date.now() - startTime,
              });
            } catch (logErr) {
              captureException(logErr, { operation: "log-ai-generation-failure" });
            }
          }

          const isAIError = error instanceof AIProviderError;
          send("error", {
            code: isAIError ? error.errorCode : ErrorCodes.AI_UNKNOWN,
            message: isAIError && error.isTransient
              ? "The AI service is busy. Please try again in a moment."
              : "Generation failed. Please try again later.",
            isTransient: isAIError ? error.isTransient : false,
            correlationId,
          });
        } finally {
          clearTimeout(deadline);
          request.signal.removeEventListener("abort", onAbort);
          // Also covers a stream that ends without a completion event.
          if (!completedSaved) {
            await releaseClaim().catch(() => {});
          }
          closeController();
        }
      },
    });

    const headers = new Headers({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      [CORRELATION_HEADER]: correlationId,
    });
    headers.set("X-RateLimit-Limit", String(rateLimit.limit));
    headers.set("X-RateLimit-Remaining", String(rateLimit.remaining));
    headers.set("X-RateLimit-Reset", rateLimit.resetAt);

    return new Response(stream, { headers });
  } catch (error) {
    captureException(error, { operation: "Generate lesson content error", correlationId });
    return NextResponse.json(
      { error: "Something went wrong. Please try again later.", correlationId },
      { status: 500 }
    );
  }
}
