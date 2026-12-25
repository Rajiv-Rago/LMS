import crypto from "node:crypto";
import mongoose from "mongoose";
import type { LearnerProfile } from "@/lib/ai/intake/profile";
import { dbConnect } from "@/lib/db";
import { Assignment, Course, Module, Lesson } from "@/lib/models";
import { AIProviderName, AITier } from "@/lib/ai/types";
import { createAIProvider } from "@/lib/ai";
import { selectLearningResources } from "@/lib/ai/services/learningResources";
import { resolveProvider } from "@/lib/ai/utils/providerResolver";
import { getUserAIPreferences } from "@/lib/ai/utils/userPreferences";
import {
  SyllabusGeneratorService,
  TargetLevel,
} from "@/lib/ai/services/syllabusGenerator";
import { LessonContentGeneratorService } from "@/lib/ai/services/lessonContentGenerator";
import { extractTargetLevel, extractComplexity } from "@/lib/ai/utils/promptUtils";
import { logAIGeneration } from "@/lib/utils/aiGenerationLogger";
import {
  finishModuleReservation,
  markModuleCompletedIfReady,
  recalculateModuleStatus,
  releaseModuleReservation,
} from "@/lib/utils/moduleStatusUpdater";
import {
  MODULE_RESERVATION_TTL_MS,
  availableLessonClaimFilter,
  availableModuleReservationFilter,
  isAuthoredLesson,
  isLessonPendingGeneration,
  pendingLessonGenerationFilter,
  validateGeneratedLessonContent,
  wasLessonPreviouslyCompleted,
  withLessonGenerationDeadline,
} from "@/lib/utils/lessonGeneration";
import { sendNotification } from "@/lib/notifications";
import { captureException } from "@/lib/logger";
import { env } from "@/lib/env";
import {
  searchYouTubeVideos,
  filterAndDedup,
} from "@youtube-core/youtubeSearch";
import { registerHandler } from "./index";

const MAX_SUMMARY_LENGTH = 2000;
const MODULE_TEST_SUFFIX = " — Module Test";
const MAX_ASSIGNMENT_TITLE_LENGTH = 200;

function buildModuleTestTitle(moduleTitle: string): string {
  const maxPrefixLength = MAX_ASSIGNMENT_TITLE_LENGTH - MODULE_TEST_SUFFIX.length;
  const prefix =
    moduleTitle.length > maxPrefixLength
      ? moduleTitle.slice(0, maxPrefixLength).trimEnd()
      : moduleTitle;
  return `${prefix}${MODULE_TEST_SUFFIX}`;
}

function isDuplicateSyllabusJobError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const mongoErr = error as {
    code?: number;
    keyPattern?: Record<string, unknown>;
    message?: string;
  };
  if (mongoErr.code !== 11000) return false;
  if (mongoErr.keyPattern && "syllabusJobId" in mongoErr.keyPattern) return true;
  return typeof mongoErr.message === "string" && mongoErr.message.includes("syllabusJobId");
}

// ──────── ai.generate-syllabus ────────
registerHandler(
  "ai.generate-syllabus",
  async (data: Record<string, unknown>) => {
    const startTime = Date.now();
    const {
      topic,
      targetLevel,
      complexity,
      estimatedDuration,
      additionalContext,
      includeVideos,
      passingScore,
      knowledgeProfile,
      learnerProfile,
      tier,
      provider,
      model,
      userId,
      jobId,
    } = data as {
      topic: string;
      targetLevel: string;
      complexity?: string;
      estimatedDuration: string;
      additionalContext?: string;
      includeVideos?: boolean;
      passingScore?: number;
      knowledgeProfile?: string;
      learnerProfile?: LearnerProfile;
      tier?: string;
      provider?: string;
      model?: string;
      userId: string;
      jobId?: string;
    };

    const userPreferences =
      tier || provider
        ? undefined
        : await getUserAIPreferences(userId);

    const resolved = resolveProvider({
      requestProvider: provider as AIProviderName,
      requestModel: model,
      requestTier: tier as AITier,
      userPreferences,
    });

    if (!resolved) {
      captureException(
        new Error(
          `Provider not configured: ${provider || process.env.AI_PROVIDER || "openai"}`
        ),
        {
          operation: "resolve-provider",
          jobType: "ai.generate-syllabus",
        }
      );
      throw new Error("AI service is temporarily unavailable");
    }

    await dbConnect();

    const normalizedJobId =
      typeof jobId === "string" && jobId.trim().length > 0 ? jobId.trim() : undefined;

    if (normalizedJobId) {
      // Ensure the unique partial index on syllabusJobId exists before relying on it.
      await Course.init();
      const existingCourse = await Course.findOne(
        { syllabusJobId: normalizedJobId },
        null,
        { includeSoftDeleted: true }
      );
      if (existingCourse) {
        return { courseId: existingCourse._id.toString() };
      }
    }

    const syllabusService = new SyllabusGeneratorService({
      provider: resolved.provider,
      apiKey: resolved.apiKey,
      model: resolved.model,
    });

    const { syllabus, usage } = await syllabusService.generateSyllabus({
      topic,
      targetLevel: targetLevel as TargetLevel,
      complexity: (complexity as "foundations" | "standard" | "deep") ?? undefined,
      estimatedDuration,
      additionalContext,
      includeVideos,
      passingScore,
      knowledgeProfile,
      learnerProfile,
    });

    const effectivePassingScore =
      typeof passingScore === "number" && passingScore >= 0 && passingScore <= 100
        ? passingScore
        : 70;

    // Each attempt uses a fresh course _id and inserts the completed Course LAST
    // as the commit point, so nothing is visible until all children and video
    // enrichments are ready.
    const courseId = new mongoose.Types.ObjectId();
    const createdModuleIds: mongoose.Types.ObjectId[] = [];
    const createdLessonIds: mongoose.Types.ObjectId[] = [];
    const createdAssignmentIds: mongoose.Types.ObjectId[] = [];
    const allNestedWrites: Promise<unknown>[] = [];
    let attemptFailed = false;

    const trackWrite = <T>(promise: Promise<T>): Promise<T> => {
      allNestedWrites.push(promise);
      return promise;
    };

    const cleanupAttemptRecords = async () => {
      // Drain all nested writes (including sibling lesson writes inside a
      // module that already rejected) before deleting ONLY this attempt's IDs.
      let settledCount = 0;
      while (settledCount < allNestedWrites.length) {
        const batch = allNestedWrites.slice(settledCount);
        settledCount = allNestedWrites.length;
        await Promise.allSettled(batch);
      }

      if (createdLessonIds.length > 0) {
        await Lesson.deleteMany({ _id: { $in: createdLessonIds } });
      }
      if (createdAssignmentIds.length > 0) {
        await Assignment.deleteMany({ _id: { $in: createdAssignmentIds } });
      }
      if (createdModuleIds.length > 0) {
        await Module.deleteMany({ _id: { $in: createdModuleIds } });
      }
    };

    let modules: InstanceType<typeof Module>[];
    try {
      const resourceProvider = createAIProvider(resolved);
      const modulePromises = syllabus.modules.map((moduleData, moduleIndex) =>
        trackWrite(
          (async () => {
            if (attemptFailed) {
              throw new Error("Syllabus attempt aborted");
            }
            const courseModule = await trackWrite(
              Module.create({
                title: moduleData.title,
                description: moduleData.description,
                course: courseId,
                order: moduleData.order ?? moduleIndex,
                contentStatus: "skeleton",
                isPublished: true,
              }).then((created) => {
                createdModuleIds.push(created._id);
                return created;
              })
            );

            const lessonPromises = moduleData.lessons.map(
              (lessonData, lessonIndex) =>
                trackWrite(
                  (async () => {
                    const isVideoLesson =
                      includeVideos &&
                      env.YOUTUBE_API_KEY &&
                      lessonData.contentType === "video" &&
                      lessonData.videoSearchQuery;

                    const learningResources = await selectLearningResources(
                      resourceProvider,
                      {
                        courseTitle: syllabus.courseTitle,
                        lessonTitle: lessonData.title,
                        lessonOutline: lessonData.outline,
                        targetLevel,
                      }
                    ).catch((error) => {
                      captureException(error, {
                        operation: "Find initial learning resources",
                      });
                      return [];
                    });

                    return trackWrite(
                      Lesson.create({
                        title: lessonData.title,
                        module: courseModule._id,
                        contentType: isVideoLesson ? "video" : "text",
                        content: "",
                        learningResources,
                        order: lessonData.order ?? lessonIndex,
                        generationStatus: "skeleton",
                        lessonOutline: isVideoLesson
                          ? lessonData.videoSearchQuery
                          : lessonData.outline,
                        isPublished: true,
                      }).then((created) => {
                        createdLessonIds.push(created._id);
                        return created;
                      })
                    );
                  })()
                )
            );

            const lessons = await Promise.all(lessonPromises);
            courseModule.lessons = lessons.map((l) => l._id);
            await trackWrite(courseModule.save());

            // Each module ends with a test gating completion (passingScore on the course).
            await trackWrite(
              Assignment.create({
                title: buildModuleTestTitle(moduleData.title),
                description: `End-of-module test for "${moduleData.title}". Score at least ${effectivePassingScore}% to mark the module as completed.`,
                course: courseId,
                module: courseModule._id,
                dueDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
                points: 100,
                submissionType: "text",
                // A draft until it has questions
                isPublished: false,
                assignmentType: "quiz",
                questions: [],
                quizSettings: { shuffleQuestions: false, showCorrectAnswers: true },
              }).then((created) => {
                createdAssignmentIds.push(created._id);
                return created;
              })
            );

            return courseModule;
          })()
        )
      );

      modules = await Promise.all(modulePromises);

      // Fill video lessons with YouTube data BEFORE committing the course document
      if (includeVideos && env.YOUTUBE_API_KEY && createdLessonIds.length > 0) {
        const videoLessons = await Lesson.find({
          _id: { $in: createdLessonIds },
          contentType: "video",
          generationStatus: "skeleton",
        });

        const fillVideoLesson = async (lesson: InstanceType<typeof Lesson>) => {
          try {
            const query = lesson.lessonOutline || lesson.title;
            const rawResults = await searchYouTubeVideos(env.YOUTUBE_API_KEY!, {
              topic: query,
              maxResults: 5,
            });

            const filtered = filterAndDedup(rawResults);

            if (filtered.length === 0) {
              lesson.contentType = "text";
              lesson.generationStatus = "skeleton";
              await trackWrite(lesson.save());
              return;
            }

            const best = filtered[0];
            lesson.videoUrl = `https://www.youtube.com/embed/${best.videoId}`;
            lesson.youtubeMetadata = {
              videoId: best.videoId,
              channelName: best.channelName,
              channelId: best.channelId,
              thumbnailUrl: best.thumbnailUrl,
              viewCount: best.viewCount,
              publishedAt: best.publishedAt
                ? new Date(best.publishedAt)
                : undefined,
              videoDuration: best.duration,
            };
            lesson.content = best.title;
            lesson.generationStatus = "completed";
            await trackWrite(lesson.save());
          } catch (videoError) {
            captureException(videoError, {
              operation: `Error fetching YouTube video for lesson ${lesson._id}`,
            });
            // A failed save can leave the video fields set in memory; saved as
            // a text lesson, the title would pass for finished content.
            lesson.contentType = "text";
            lesson.generationStatus = "skeleton";
            lesson.content = "";
            lesson.videoUrl = undefined;
            lesson.youtubeMetadata = undefined;
            await trackWrite(lesson.save());
          }
        };

        await Promise.allSettled(videoLessons.map(fillVideoLesson));

        if (videoLessons.length > 0) {
          const affectedModuleIds = [
            ...new Set(videoLessons.map((lesson) => lesson.module.toString())),
          ];
          await Promise.all(
            affectedModuleIds.map((modId) => recalculateModuleStatus(modId))
          );
        }
      }
    } catch (persistError) {
      attemptFailed = true;
      await cleanupAttemptRecords().catch((cleanupError) => {
        captureException(cleanupError, {
          operation: "Cleanup partial syllabus records after persistence failure",
        });
      });
      throw persistError;
    }

    // Commit point: insert the completed course document last.
    let course;
    try {
      course = await Course.create({
        _id: courseId,
        title: syllabus.courseTitle,
        description: syllabus.courseDescription,
        instructor: userId,
        owner: userId,
        modules: modules.map((m) => m._id),
        syllabusStatus: "completed",
        ...(normalizedJobId ? { syllabusJobId: normalizedJobId } : {}),
        learnerProfile,
        syllabusPrompt: `Topic: ${topic}\nLevel: ${targetLevel}\nComplexity: ${complexity ?? targetLevel}\nDuration: ${estimatedDuration}\nPassing Score: ${effectivePassingScore}${additionalContext ? `\nContext: ${additionalContext}` : ""}${knowledgeProfile ? `\nKnowledge Profile: ${knowledgeProfile}` : ""}`,
        passingScore: effectivePassingScore,
        aiPreferences: {
          defaultProvider: resolved.provider,
          defaultModel: resolved.model,
        },
        references: syllabus.references ?? [],
        isPublished: true,
      });
    } catch (courseCreateError) {
      attemptFailed = true;
      // The insert may have applied even though it reported an error. Never
      // delete the children of a course that exists (if this check itself
      // fails, the records are left in place).
      const committed = await Course.exists({ _id: courseId }).setOptions({
        includeSoftDeleted: true,
      });
      if (committed) {
        captureException(courseCreateError, {
          operation: "Syllabus course insert reported an error after applying",
        });
        return { courseId: courseId.toString() };
      }

      // After a timeout or lost connection the insert may still apply later, so
      // only clean up when the database or validation definitely refused it.
      // Otherwise the children stay behind, unreachable but harmless.
      const refused =
        courseCreateError instanceof mongoose.Error.ValidationError ||
        (courseCreateError as { code?: unknown } | null)?.code === 11000;
      if (refused) {
        await cleanupAttemptRecords().catch((cleanupError) => {
          captureException(cleanupError, {
            operation: "Cleanup syllabus child records after course insert failure",
          });
        });
      }

      if (normalizedJobId && isDuplicateSyllabusJobError(courseCreateError)) {
        const existingCourse = await Course.findOne(
          { syllabusJobId: normalizedJobId },
          null,
          { includeSoftDeleted: true }
        );
        if (existingCourse) {
          return { courseId: existingCourse._id.toString() };
        }
      }

      throw courseCreateError;
    }

    await logAIGeneration({
      user: userId,
      course: course._id.toString(),
      generationType: "syllabus",
      provider: resolved.provider,
      model: resolved.model || "default",
      prompt: `Topic: ${topic}\nLevel: ${targetLevel}\nDuration: ${estimatedDuration}${additionalContext ? `\nContext: ${additionalContext}` : ""}`,
      response: JSON.stringify(syllabus),
      tokenUsage: usage,
      status: "completed",
      durationMs: Date.now() - startTime,
    });

    await sendNotification({
      userId,
      type: "ai.generation.completed",
      title: "Course generated",
      message: `Course "${syllabus.courseTitle}" has been generated`,
      link: `/courses/${course._id}`,
    });

    return { courseId: course._id.toString() };
  }
);

// ──────── ai.generate-module-content ────────
registerHandler(
  "ai.generate-module-content",
  async (data: Record<string, unknown>) => {
    const startTime = Date.now();
    const {
      courseId,
      moduleId,
      tier,
      provider,
      model,
      userId,
      reservationId,
    } = data as {
      courseId: string;
      moduleId: string;
      tier?: string;
      provider?: string;
      model?: string;
      userId: string;
      reservationId?: string;
    };

    await dbConnect();

    const course = await Course.findOne({
      _id: courseId,
      owner: userId,
    });

    if (!course) throw new Error("Course not found");

    const userPreferences =
      tier || provider
        ? undefined
        : await getUserAIPreferences(userId);

    const resolved = resolveProvider({
      requestProvider: provider as AIProviderName,
      requestModel: model,
      requestTier: tier as AITier,
      coursePreferences: course.aiPreferences,
      userPreferences,
    });

    if (!resolved) {
      captureException(
        new Error(`Provider not configured: ${provider || "default"}`),
        {
          operation: "resolve-provider",
          jobType: "ai.generate-module-content",
        }
      );
      throw new Error("AI service is temporarily unavailable");
    }

    const courseModule = await Module.findOne({
      _id: moduleId,
      course: courseId,
    });

    if (!courseModule) throw new Error("Module not found");

    const targetLevel = extractTargetLevel(course.syllabusPrompt);
    const lessons = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    const hasPendingLessons = lessons.some((l) => isLessonPendingGeneration(l));

    // Ownership check via dedicated Module reservation fields:
    // - If a reservationId was passed by the route, verify ownership and keep
    //   that same id across retries; if it belongs to someone else, do nothing.
    // - If invoked directly without a reservationId, acquire a temporary one
    //   only when available.
    const hasRouteReservation =
      typeof reservationId === "string" && reservationId.length > 0;
    const effectiveReservationId = hasRouteReservation
      ? reservationId
      : crypto.randomUUID();
    const now = Date.now();

    if (hasRouteReservation) {
      const updateSet: Record<string, unknown> = {
        generationReservationExpiresAt: new Date(now + MODULE_RESERVATION_TTL_MS),
      };
      if (hasPendingLessons) {
        updateSet.contentStatus = "generating";
        updateSet.generationConfig = {
          provider: resolved.provider,
          model: resolved.model,
        };
      }

      const claimed = await Module.findOneAndUpdate(
        {
          _id: moduleId,
          course: courseId,
          generationReservationId: effectiveReservationId,
        },
        { $set: updateSet },
        { returnDocument: "after" }
      );

      if (!claimed) {
        // Reservation belongs to someone else or was already released: do nothing.
        return {
          moduleId,
          totalLessons: lessons.length,
          failedLessons: 0,
          skippedLessons: lessons.length,
          reservationLost: true,
          durationMs: Date.now() - startTime,
        };
      }
    } else if (hasPendingLessons) {
      const claimed = await Module.findOneAndUpdate(
        {
          _id: moduleId,
          course: courseId,
          ...availableModuleReservationFilter(now),
        },
        {
          $set: {
            generationReservationId: effectiveReservationId,
            generationReservationExpiresAt: new Date(
              now + MODULE_RESERVATION_TTL_MS
            ),
            contentStatus: "generating",
            generationConfig: {
              provider: resolved.provider,
              model: resolved.model,
            },
          },
        },
        { returnDocument: "after" }
      );

      if (!claimed) {
        return {
          moduleId,
          totalLessons: lessons.length,
          failedLessons: 0,
          skippedLessons: lessons.length,
          reservationLost: true,
          durationMs: Date.now() - startTime,
        };
      }
    } else {
      // Direct invocation with no pending lessons and no route reservation:
      // preserve generationConfig and just ensure status is consistent.
      await recalculateModuleStatus(moduleId);
      return {
        moduleId,
        totalLessons: lessons.length,
        failedLessons: 0,
        skippedLessons: lessons.length,
        durationMs: Date.now() - startTime,
      };
    }

    const lessonService = new LessonContentGeneratorService({
      provider: resolved.provider,
      apiKey: resolved.apiKey,
      model: resolved.model,
    });

    let previousLessonsSummary = "";
    let skippedLessons = 0;
    const failedLessonIds = new Set<string>();
    let reservationLost = false;

    try {
      for (const lesson of lessons) {
        if (!isLessonPendingGeneration(lesson)) {
          skippedLessons++;
          if (lesson.keyTakeaways && lesson.keyTakeaways.length > 0) {
            previousLessonsSummary += `\n${lesson.title}: ${lesson.keyTakeaways.join("; ")}`;
          }
          continue;
        }

        // Renew reservation expiry conditional on our reservation id before spending AI calls
        const renewed = await Module.updateOne(
          { _id: moduleId, generationReservationId: effectiveReservationId },
          {
            $set: {
              generationReservationExpiresAt: new Date(
                Date.now() + MODULE_RESERVATION_TTL_MS
              ),
            },
          }
        );
        if (renewed.matchedCount === 0) {
          reservationLost = true;
          break;
        }

        const lessonStartTime = Date.now();
        const claimTimestamp = new Date();
        const previousLesson = await Lesson.findOneAndUpdate(
          {
            _id: lesson._id,
            ...pendingLessonGenerationFilter(claimTimestamp.getTime()),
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
          const latest = await Lesson.findById(lesson._id);
          if (latest?.keyTakeaways && latest.keyTakeaways.length > 0) {
            previousLessonsSummary += `\n${latest.title}: ${latest.keyTakeaways.join("; ")}`;
          }
          skippedLessons++;
          continue;
        }

        const wasCompleted = wasLessonPreviouslyCompleted(previousLesson);
        const claimFilter = {
          _id: lesson._id,
          generationStatus: "generating" as const,
          updatedAt: claimTimestamp,
        };
        const config = {
          provider: resolved.provider,
          model: resolved.model,
        };

        let summaryForPrompt = previousLessonsSummary;
        if (summaryForPrompt.length > MAX_SUMMARY_LENGTH) {
          summaryForPrompt = summaryForPrompt.slice(-MAX_SUMMARY_LENGTH);
        }

        let result;
        let validated;
        try {
          result = await withLessonGenerationDeadline((signal) =>
            lessonService.generateLessonContent(
              {
                courseTitle: course.title,
                courseDescription: course.description,
                moduleTitle: courseModule.title,
                lessonTitle: lesson.title,
                lessonOutline: lesson.lessonOutline || "",
                previousLessonsSummary: summaryForPrompt || undefined,
                targetLevel,
                courseDepth: extractComplexity(course.syllabusPrompt),
                learnerProfile: course.learnerProfile,
                tier: (tier as AITier) || undefined,
                signal,
              },
              course.references ?? []
            )
          );
          validated = validateGeneratedLessonContent({
            content: result.content.content,
            keyTakeaways: result.content.keyTakeaways,
          });
        } catch (lessonError) {
          failedLessonIds.add(lesson._id.toString());
          captureException(lessonError, {
            operation: `Error generating lesson ${lesson._id}`,
          });
          if (wasCompleted) {
            await Lesson.updateOne(claimFilter, {
              $set: { generationStatus: "completed" },
            });
            if (
              previousLesson.keyTakeaways &&
              previousLesson.keyTakeaways.length > 0
            ) {
              previousLessonsSummary += `\n${lesson.title}: ${previousLesson.keyTakeaways.join("; ")}`;
            }
          } else {
            await Lesson.updateOne(claimFilter, {
              $set: {
                generationStatus: "failed",
                generationConfig: config,
              },
            });
          }

          await logAIGeneration({
            user: userId,
            course: courseId,
            module: moduleId,
            lesson: lesson._id.toString(),
            generationType: "lesson_content",
            provider: resolved.provider,
            model: resolved.model || "default",
            prompt: `Generate content for lesson: ${lesson.title}`,
            status: "failed",
            error:
              lessonError instanceof Error
                ? lessonError.message
                : "Unknown error",
            durationMs: Date.now() - lessonStartTime,
          });
          continue;
        }

        try {
          const { content, usage } = result;
          const updateFields: Record<string, unknown> = {
            sources: content.sources || [],
            learningResources: content.learningResources || [],
            content: validated.content,
            keyTakeaways: validated.keyTakeaways,
            generationStatus: "completed",
            generationConfig: config,
          };
          if (previousLesson.content) {
            updateFields.previousContent = previousLesson.content;
            updateFields.previousKeyTakeaways = previousLesson.keyTakeaways || [];
            updateFields.previousSources = previousLesson.sources || [];
            updateFields.previousLearningResources =
              previousLesson.learningResources || [];
          }

          const saved = await Lesson.updateOne(
            claimFilter,
            { $set: updateFields },
            { runValidators: true }
          );
          if (!saved.matchedCount) {
            continue;
          }

          await logAIGeneration({
            user: userId,
            course: courseId,
            module: moduleId,
            lesson: lesson._id.toString(),
            generationType: "lesson_content",
            provider: resolved.provider,
            model: resolved.model || "default",
            prompt: `Generate content for lesson: ${lesson.title}\nOutline: ${lesson.lessonOutline}`,
            response: validated.content.substring(0, 5000),
            tokenUsage: usage,
            status: "completed",
            durationMs: Date.now() - lessonStartTime,
          });

          if (validated.keyTakeaways.length > 0) {
            previousLessonsSummary += `\n${lesson.title}: ${validated.keyTakeaways.join("; ")}`;
          }
        } catch (saveError) {
          failedLessonIds.add(lesson._id.toString());
          captureException(saveError, {
            operation: `Error saving generated lesson ${lesson._id}`,
          });
          await Lesson.updateOne(claimFilter, {
            $set: { generationStatus: wasCompleted ? "completed" : "failed" },
          }).catch(() => {});
        }
      }
    } catch (unexpectedError) {
      // If we created a local reservation (not passed in job data), release it;
      // route-owned reservations stay alive across worker retries and are
      // released by the worker on final failure.
      if (!hasRouteReservation) {
        await releaseModuleReservation(moduleId, effectiveReservationId).catch(
          () => {}
        );
      }
      throw unexpectedError;
    }

    if (reservationLost) {
      return {
        moduleId,
        totalLessons: lessons.length,
        failedLessons: failedLessonIds.size,
        skippedLessons,
        reservationLost: true,
        durationMs: Date.now() - startTime,
      };
    }

    // End the reservation conditional on our reservation id and write final module status.
    await finishModuleReservation(moduleId, effectiveReservationId);

    const jobFailedCount = failedLessonIds.size;
    const lessonWord = jobFailedCount === 1 ? "lesson" : "lessons";

    await sendNotification({
      userId,
      type:
        jobFailedCount > 0
          ? "ai.generation.partial_failure"
          : "ai.generation.completed",
      title:
        jobFailedCount > 0
          ? "Content generation finished with failures"
          : "Content generation complete",
      message:
        jobFailedCount > 0
          ? `Module "${courseModule.title}" finished with ${jobFailedCount} failed ${lessonWord}.`
          : `Module "${courseModule.title}" content has been generated`,
      link: `/courses/${courseId}`,
      metadata: {
        moduleId,
        totalLessons: lessons.length,
        failedLessons: jobFailedCount,
      },
    });

    return {
      moduleId,
      totalLessons: lessons.length,
      failedLessons: jobFailedCount,
      skippedLessons,
      durationMs: Date.now() - startTime,
    };
  }
);

// ──────── ai.generate-lesson-content ────────
registerHandler(
  "ai.generate-lesson-content",
  async (data: Record<string, unknown>) => {
    const startTime = Date.now();
    const {
      courseId,
      lessonId,
      tier,
      provider,
      model,
      feedback,
      userId,
    } = data as {
      courseId: string;
      lessonId: string;
      tier?: string;
      provider?: string;
      model?: string;
      feedback?: string;
      userId: string;
    };

    await dbConnect();

    const course = await Course.findOne({
      _id: courseId,
      $or: [{ owner: userId }, { instructor: userId }],
    });

    if (!course) throw new Error("Course not found");

    const lesson = await Lesson.findById(lessonId);
    if (!lesson) throw new Error("Lesson not found");

    const courseModule = await Module.findOne({
      _id: lesson.module,
      course: courseId,
    });
    if (!courseModule) throw new Error("Module not found");

    const userPreferences =
      tier || provider
        ? undefined
        : await getUserAIPreferences(userId);

    const resolved = resolveProvider({
      requestProvider: provider as AIProviderName,
      requestModel: model,
      requestTier: tier as AITier,
      coursePreferences: course.aiPreferences,
      userPreferences,
    });

    if (!resolved) {
      captureException(
        new Error(`Provider not configured: ${provider || "default"}`),
        {
          operation: "resolve-provider",
          jobType: "ai.generate-lesson-content",
        }
      );
      throw new Error("AI service is temporarily unavailable");
    }

    const lessonService = new LessonContentGeneratorService({
      provider: resolved.provider,
      apiKey: resolved.apiKey,
      model: resolved.model,
    });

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
      previousLessonsSummary = previousLessonsSummary.slice(
        -MAX_SUMMARY_LENGTH
      );
    }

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
      throw new Error("Lesson is already being generated");
    }

    const wasCompleted = wasLessonPreviouslyCompleted(previousLesson);
    const wasAuthored = isAuthoredLesson(previousLesson);
    const shouldPreserveStatus = wasCompleted || wasAuthored;
    const claimFilter = {
      _id: lessonId,
      generationStatus: "generating" as const,
      updatedAt: claimTimestamp,
    };
    const config = {
      provider: resolved.provider,
      model: resolved.model,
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

    let result;
    let validated;
    try {
      result = await withLessonGenerationDeadline((signal) =>
        lessonService.generateLessonContent(
          {
            courseTitle: course.title,
            courseDescription: course.description,
            moduleTitle: courseModule.title,
            lessonTitle: lesson.title,
            lessonOutline: lesson.lessonOutline || "",
            previousLessonsSummary: previousLessonsSummary || undefined,
            targetLevel,
            courseDepth: extractComplexity(course.syllabusPrompt),
            learnerProfile: course.learnerProfile,
            feedback: feedback || undefined,
            previousContent: feedback ? previousLesson.content : undefined,
            tier: (tier as AITier) || undefined,
            signal,
          },
          course.references ?? []
        )
      );
      validated = validateGeneratedLessonContent({
        content: result.content.content,
        keyTakeaways: result.content.keyTakeaways,
      });
    } catch (generateError) {
      captureException(generateError, {
        operation: "Error generating lesson content in job",
      });
      await releaseClaim();

      await logAIGeneration({
        user: userId,
        course: courseId,
        module: courseModule._id.toString(),
        lesson: lessonId,
        generationType: "lesson_content",
        provider: resolved.provider,
        model: resolved.model || "default",
        prompt: `Generate content for lesson: ${lesson.title}`,
        status: "failed",
        error:
          generateError instanceof Error
            ? generateError.message
            : "Unknown error",
        durationMs: Date.now() - startTime,
      });

      throw generateError;
    }

    const { content, usage } = result;
    const updateFields: Record<string, unknown> = {
      content: validated.content,
      keyTakeaways: validated.keyTakeaways,
      sources: content.sources || [],
      learningResources: content.learningResources || [],
      generationStatus: "completed",
      generationConfig: config,
    };
    if (previousLesson.content) {
      updateFields.previousContent = previousLesson.content;
      updateFields.previousKeyTakeaways = previousLesson.keyTakeaways || [];
      updateFields.previousSources = previousLesson.sources || [];
      updateFields.previousLearningResources =
        previousLesson.learningResources || [];
    }

    try {
      const saved = await Lesson.updateOne(
        claimFilter,
        { $set: updateFields },
        { runValidators: true }
      );
      if (!saved.matchedCount) {
        throw new Error("Lesson generation was interrupted; please retry");
      }
    } catch (saveError) {
      await releaseClaim().catch(() => {});
      throw saveError;
    }

    await logAIGeneration({
      user: userId,
      course: courseId,
      module: courseModule._id.toString(),
      lesson: lessonId,
      generationType: "lesson_content",
      provider: resolved.provider,
      model: resolved.model || "default",
      prompt: `Generate content for lesson: ${lesson.title}\nOutline: ${lesson.lessonOutline}`,
      response: validated.content.substring(0, 5000),
      tokenUsage: usage,
      status: "completed",
      durationMs: Date.now() - startTime,
    });

    const moduleCompleted = await markModuleCompletedIfReady(
      courseModule._id.toString()
    );
    if (!moduleCompleted) {
      await recalculateModuleStatus(courseModule._id.toString());
    }

    return {
      lessonId,
      learningResources: content.learningResources || [],
      sources: content.sources || [],
      durationMs: Date.now() - startTime,
    };
  }
);
