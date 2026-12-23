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
import { recalculateModuleStatus } from "@/lib/utils/moduleStatusUpdater";
import { markModuleCompletedIfReady } from "@/lib/utils/moduleStatusUpdater";
import {
  availableLessonClaimFilter,
  availableModuleGenerationFilter,
  isAuthoredLesson,
  isLessonPendingGeneration,
  pendingLessonGenerationFilter,
  validateGeneratedLessonContent,
  wasLessonPreviouslyCompleted,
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

async function cleanupIncompleteSyllabusCourse(
  courseId: mongoose.Types.ObjectId
): Promise<void> {
  const existingModules = await Module.find({ course: courseId }, { _id: 1 }).lean();
  const moduleIds = existingModules.map((m) => m._id);
  if (moduleIds.length > 0) {
    await Lesson.deleteMany({ module: { $in: moduleIds } });
  }
  await Assignment.deleteMany({ course: courseId });
  await Module.deleteMany({ course: courseId });
  await Course.deleteOne({ _id: courseId });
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
      captureException(new Error(`Provider not configured: ${provider || process.env.AI_PROVIDER || "openai"}`), {
        operation: "resolve-provider",
        jobType: "ai.generate-syllabus",
      });
      throw new Error("AI service is temporarily unavailable");
    }

    await dbConnect();

    // Tie the course document deterministically to its queue job _id so a hard crash
    // followed by a queue retry never produces duplicate courses.
    const deterministicCourseId =
      jobId && mongoose.Types.ObjectId.isValid(jobId)
        ? new mongoose.Types.ObjectId(jobId)
        : undefined;

    if (deterministicCourseId) {
      const existingCourse = await Course.findOne({
        _id: deterministicCourseId,
        owner: userId,
      });
      if (existingCourse) {
        if (existingCourse.syllabusStatus === "completed") {
          return { courseId: existingCourse._id.toString() };
        }
        // Previous attempt crashed partway through persistence — clean up its partial records.
        await cleanupIncompleteSyllabusCourse(deterministicCourseId);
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

    const course = await Course.create({
      ...(deterministicCourseId ? { _id: deterministicCourseId } : {}),
      title: syllabus.courseTitle,
      description: syllabus.courseDescription,
      instructor: userId,
      owner: userId,
      syllabusStatus: "generating",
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

    const createdModuleIds: mongoose.Types.ObjectId[] = [];
    const createdLessonIds: mongoose.Types.ObjectId[] = [];
    const createdAssignmentIds: mongoose.Types.ObjectId[] = [];
    let modulePromises: Promise<InstanceType<typeof Module>>[] = [];

    let modules: InstanceType<typeof Module>[];
    try {
      const resourceProvider = createAIProvider(resolved);
      modulePromises = syllabus.modules.map(
        async (moduleData, moduleIndex) => {
          const courseModule = await Module.create({
            title: moduleData.title,
            description: moduleData.description,
            course: course._id,
            order: moduleData.order ?? moduleIndex,
            contentStatus: "skeleton",
            isPublished: true,
          });
          createdModuleIds.push(courseModule._id);

          const lessonPromises = moduleData.lessons.map(
            async (lessonData, lessonIndex) => {
              const isVideoLesson =
                includeVideos &&
                lessonData.contentType === "video" &&
                lessonData.videoSearchQuery;

              const learningResources = await selectLearningResources(resourceProvider, {
                courseTitle: syllabus.courseTitle,
                lessonTitle: lessonData.title,
                lessonOutline: lessonData.outline,
                targetLevel,
              }).catch(error => {
                captureException(error, { operation: "Find initial learning resources" });
                return [];
              });

              const createdLesson = await Lesson.create({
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
              });
              createdLessonIds.push(createdLesson._id);
              return createdLesson;
            }
          );

          const lessons = await Promise.all(lessonPromises);
          courseModule.lessons = lessons.map((l) => l._id);
          await courseModule.save();

          // Each module ends with a test gating completion (passingScore on the course).
          // Created as a placeholder quiz; questions are filled by lesson-content generation later.
          const assignment = await Assignment.create({
            title: buildModuleTestTitle(moduleData.title),
            description: `End-of-module test for "${moduleData.title}". Score at least ${effectivePassingScore}% to mark the module as completed.`,
            course: course._id,
            module: courseModule._id,
            dueDate: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
            points: 100,
            submissionType: "text",
            isPublished: true,
            assignmentType: "quiz",
            questions: [],
            quizSettings: { shuffleQuestions: false, showCorrectAnswers: true },
          });
          createdAssignmentIds.push(assignment._id);

          return courseModule;
        }
      );

      modules = await Promise.all(modulePromises);
      course.modules = modules.map((m) => m._id);
      course.syllabusStatus = "completed";
      await course.save();
    } catch (persistError) {
      // Wait for any concurrent module/lesson writes to settle before deleting
      // only the records created by this failed attempt.
      await Promise.allSettled(modulePromises);
      try {
        if (createdLessonIds.length > 0) {
          await Lesson.deleteMany({ _id: { $in: createdLessonIds } });
        }
        if (createdAssignmentIds.length > 0) {
          await Assignment.deleteMany({ _id: { $in: createdAssignmentIds } });
        }
        if (createdModuleIds.length > 0) {
          await Lesson.deleteMany({ module: { $in: createdModuleIds } });
          await Module.deleteMany({ _id: { $in: createdModuleIds } });
        }
        await Assignment.deleteMany({ course: course._id });
        await Module.deleteMany({ course: course._id });
        await Course.deleteOne({ _id: course._id });
      } catch (cleanupError) {
        captureException(cleanupError, {
          operation: "Cleanup partial syllabus records after persistence failure",
        });
        await Course.updateOne(
          { _id: course._id },
          { $set: { syllabusStatus: "failed" } }
        ).catch(() => {});
      }
      throw persistError;
    }

    // Fill video lessons with YouTube data if applicable
    if (includeVideos && env.YOUTUBE_API_KEY) {
      const videoLessons = await Lesson.find({
        module: { $in: modules.map((m) => m._id) },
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
            await lesson.save();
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
          await lesson.save();
        } catch (videoError) {
          captureException(videoError, {
            operation: `Error fetching YouTube video for lesson ${lesson._id}`,
          });
          lesson.contentType = "text";
          lesson.generationStatus = "skeleton";
          await lesson.save();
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
      reservationTimestamp,
    } = data as {
      courseId: string;
      moduleId: string;
      tier?: string;
      provider?: string;
      model?: string;
      userId: string;
      reservationTimestamp?: string;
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
      captureException(new Error(`Provider not configured: ${provider || "default"}`), {
        operation: "resolve-provider",
        jobType: "ai.generate-module-content",
      });
      throw new Error("AI service is temporarily unavailable");
    }

    const courseModule = await Module.findOne({
      _id: moduleId,
      course: courseId,
    }).populate("lessons");

    if (!courseModule) throw new Error("Module not found");

    const lessonService = new LessonContentGeneratorService({
      provider: resolved.provider,
      apiKey: resolved.apiKey,
      model: resolved.model,
    });

    const targetLevel = extractTargetLevel(course.syllabusPrompt);
    const lessons = await Lesson.find({ module: moduleId }).sort({ order: 1 });
    const hasPendingLessons = lessons.some((l) => isLessonPendingGeneration(l));

    if (hasPendingLessons) {
      const claimNow = new Date();
      const parsedReservation = reservationTimestamp
        ? new Date(reservationTimestamp)
        : null;
      const hasValidReservation =
        parsedReservation !== null && !Number.isNaN(parsedReservation.getTime());

      const moduleClaimFilter = hasValidReservation
        ? {
            _id: moduleId,
            course: courseId,
            $or: [
              { contentStatus: "generating", updatedAt: parsedReservation },
              ...availableModuleGenerationFilter(claimNow.getTime()).$or,
            ],
          }
        : {
            _id: moduleId,
            course: courseId,
            ...availableModuleGenerationFilter(claimNow.getTime()),
          };

      const claimedModule = await Module.findOneAndUpdate(
        moduleClaimFilter,
        {
          $set: {
            contentStatus: "generating",
            generationConfig: {
              provider: resolved.provider,
              model: resolved.model,
            },
            updatedAt: claimNow,
          },
        },
        { new: true, timestamps: false }
      );

      if (!claimedModule) {
        throw new Error("Module is already being generated");
      }
    }

    let previousLessonsSummary = "";
    let skippedLessons = 0;
    let failedAttempts = 0;

    try {
      for (const lesson of lessons) {
        if (lesson.generationStatus === "completed") {
          skippedLessons++;
          if (lesson.keyTakeaways && lesson.keyTakeaways.length > 0) {
            previousLessonsSummary += `\n${lesson.title}: ${lesson.keyTakeaways.join("; ")}`;
          }
          continue;
        }

        if (!isLessonPendingGeneration(lesson)) {
          skippedLessons++;
          if (lesson.keyTakeaways && lesson.keyTakeaways.length > 0) {
            previousLessonsSummary += `\n${lesson.title}: ${lesson.keyTakeaways.join("; ")}`;
          }
          continue;
        }

        // Refresh module reservation lease while actively processing lessons
        await Module.updateOne(
          { _id: moduleId, contentStatus: "generating" },
          { $set: { updatedAt: new Date() } }
        ).catch(() => {});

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
          if (
            latest?.generationStatus === "completed" &&
            latest.keyTakeaways &&
            latest.keyTakeaways.length > 0
          ) {
            previousLessonsSummary += `\n${latest.title}: ${latest.keyTakeaways.join("; ")}`;
          }
          skippedLessons++;
          continue;
        }

        const wasCompleted = wasLessonPreviouslyCompleted(previousLesson);
        const claimFilter = {
          _id: lesson._id,
          generationStatus: "generating",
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
          result = await lessonService.generateLessonContent(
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
            },
            course.references ?? []
          );
          validated = validateGeneratedLessonContent({
            content: result.content.content,
            keyTakeaways: result.content.keyTakeaways,
          });
        } catch (lessonError) {
          failedAttempts++;
          captureException(lessonError, {
            operation: `Error generating lesson ${lesson._id}`,
          });
          if (wasCompleted) {
            // Preserve previously completed lesson content, status, and original generationConfig
            await Lesson.updateOne(claimFilter, {
              $set: { generationStatus: "completed" },
            });
            if (previousLesson.keyTakeaways && previousLesson.keyTakeaways.length > 0) {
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
            updateFields.previousLearningResources = previousLesson.learningResources || [];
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
          failedAttempts++;
          captureException(saveError, {
            operation: `Error saving generated lesson ${lesson._id}`,
          });
          await Lesson.updateOne(claimFilter, {
            $set: { generationStatus: wasCompleted ? "completed" : "failed" },
          }).catch(() => {});
        }
      }
    } finally {
      await recalculateModuleStatus(moduleId);
    }

    const failedLessons = await Lesson.countDocuments({
      module: moduleId,
      generationStatus: "failed",
    });

    const reportedFailureCount = failedLessons > 0 ? failedLessons : failedAttempts;
    const lessonWord = reportedFailureCount === 1 ? "lesson" : "lessons";

    await sendNotification({
      userId,
      type:
        reportedFailureCount > 0
          ? "ai.generation.partial_failure"
          : "ai.generation.completed",
      title:
        reportedFailureCount > 0
          ? "Content generation finished with failures"
          : "Content generation complete",
      message:
        failedLessons > 0
          ? `Module "${courseModule.title}" finished with ${failedLessons} failed ${lessonWord}. Retry the module to generate the remaining content.`
          : failedAttempts > 0
            ? `Module "${courseModule.title}" finished with ${failedAttempts} failed ${lessonWord}; existing completed content was preserved.`
            : `Module "${courseModule.title}" content has been generated`,
      link: `/courses/${courseId}`,
      metadata: {
        moduleId,
        totalLessons: lessons.length,
        failedLessons,
      },
    });

    return {
      moduleId,
      totalLessons: lessons.length,
      failedLessons,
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
      $or: [{ owner: userId }, { instructor: userId }, { sharedWith: userId }],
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
      captureException(new Error(`Provider not configured: ${provider || "default"}`), {
        operation: "resolve-provider",
        jobType: "ai.generate-lesson-content",
      });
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
      generationStatus: "generating",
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
      result = await lessonService.generateLessonContent(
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
        },
        course.references ?? []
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
