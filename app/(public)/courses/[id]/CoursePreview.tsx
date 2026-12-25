"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2 } from "lucide-react";
import { useToast } from "@/lib/hooks/useToast";
import ShareDialog from "@/components/course/ShareDialog";
import ReportDialog from "@/components/course/ReportDialog";
import CourseProgressBar, { LessonDoneMark } from "@/components/course/CourseProgressBar";
import { lessonHref, useCourseProgress } from "@/lib/hooks/useCourseProgress";
import Button from "@/components/ui/Button";
import { Skeleton, SkeletonText } from "@/components/ui/Skeleton";

interface Lesson {
  _id: string;
  title: string;
  contentType: string;
  order: number;
  isPublished?: boolean;
}

interface Module {
  _id: string;
  title: string;
  order: number;
  isPublished?: boolean;
  lessons: Lesson[];
}

interface Course {
  _id: string;
  title: string;
  description: string;
  instructor: { _id: string; name: string } | null;
  enrolledCount: number;
  accessLevel: string;
  owner?: string;
  syllabusStatus?: string;
  aiPreferences?: { defaultProvider: string };
  youtubeMetadata?: { skillLevel: string };
  moderationRemovedAt?: string | null;
  modules: Array<{ _id: string; title: string; lessons: unknown[] }>;
}

interface Permissions {
  canEdit: boolean;
  canEnroll: boolean;
  isEnrolled: boolean;
  isInstructor: boolean;
  isSharedWith?: boolean;
}

function DocumentIcon() {
  return (
    <svg className="w-4 h-4 shrink-0 text-zinc-400" aria-hidden="true" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
    </svg>
  );
}

function VideoIcon() {
  return (
    <svg className="w-4 h-4 shrink-0 text-zinc-400" aria-hidden="true" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
    </svg>
  );
}

function ChevronIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className={`w-5 h-5 shrink-0 text-zinc-400 transition-transform ${expanded ? "rotate-90" : ""}`}
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={2}
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
    </svg>
  );
}

function getLessonIcon(contentType: string) {
  if (contentType === "video") return <VideoIcon />;
  return <DocumentIcon />;
}

function SkeletonPreview() {
  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-12 space-y-6">
      <Skeleton className="h-10 w-2/3" />
      <Skeleton className="h-4 w-32" />
      <SkeletonText lines={3} />
      <Skeleton className="h-12 w-40" />
      <Skeleton className="h-6 w-32" />
      <div className="space-y-2">
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-12 w-full" />
        ))}
      </div>
    </div>
  );
}

export default function CoursePreview({
  courseId,
  mode = "preview",
}: {
  courseId: string;
  mode?: "preview" | "overview";
}) {
  const router = useRouter();
  const toast = useToast();
  const [course, setCourse] = useState<Course | null>(null);
  const [modules, setModules] = useState<Module[]>([]);
  const [permissions, setPermissions] = useState<Permissions | null>(null);
  const [loading, setLoading] = useState(true);
  const [enrolling, setEnrolling] = useState(false);
  const [error, setError] = useState(false);
  const [userExpandedState, setUserExpandedState] = useState<{
    courseId: string;
    ids: Set<string>;
  } | null>(null);
  const [lockedLesson, setLockedLesson] = useState<string | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);

  const isOverview = mode === "overview";

  useEffect(() => {
    let active = true;
    async function loadCourse() {
      try {
        const [courseRes, modulesRes] = await Promise.all([
          fetch(`/api/courses/${courseId}`, { cache: "no-store" }),
          fetch(`/api/courses/${courseId}/modules`, { cache: "no-store" }),
        ]);

        if (!active) return;

        if (!courseRes.ok) {
          setError(true);
          return;
        }

        const courseData = await courseRes.json();
        if (!active) return;
        setCourse(courseData.course);
        setPermissions(courseData.permissions);

        if (modulesRes.ok) {
          const modulesData = await modulesRes.json();
          if (!active) return;
          setModules(modulesData.modules || []);
        }
      } catch {
        if (active) setError(true);
      } finally {
        if (active) setLoading(false);
      }
    }

    loadCourse();
    return () => {
      active = false;
    };
  }, [courseId]);

  const canOpenLessons = Boolean(
    permissions?.isEnrolled || permissions?.canEdit || permissions?.isSharedWith
  );
  const shouldLoadProgress = Boolean(
    !loading && course && (isOverview || canOpenLessons)
  );
  const { progress } = useCourseProgress(courseId, shouldLoadProgress);

  const completedLessonIds = useMemo(
    () => new Set(progress?.completedLessonIds ?? []),
    [progress?.completedLessonIds]
  );

  const sortedModules = useMemo(
    () => [...modules].sort((a, b) => a.order - b.order),
    [modules]
  );

  const defaultExpandedModuleId = useMemo(() => {
    if (!isOverview || sortedModules.length === 0) return null;
    const continueModId = progress?.continueLesson?.moduleId;
    if (continueModId && sortedModules.some((m) => m._id === continueModId)) {
      return continueModId;
    }
    return sortedModules[0]._id;
  }, [isOverview, sortedModules, progress?.continueLesson?.moduleId]);

  const expandedModules = useMemo(() => {
    if (userExpandedState && userExpandedState.courseId === courseId) {
      return userExpandedState.ids;
    }
    return defaultExpandedModuleId
      ? new Set([defaultExpandedModuleId])
      : new Set<string>();
  }, [userExpandedState, courseId, defaultExpandedModuleId]);

  function toggleModule(moduleId: string) {
    setUserExpandedState((prev) => {
      const base =
        prev && prev.courseId === courseId
          ? prev.ids
          : defaultExpandedModuleId
            ? new Set([defaultExpandedModuleId])
            : new Set<string>();
      const next = new Set(base);
      if (next.has(moduleId)) {
        next.delete(moduleId);
      } else {
        next.add(moduleId);
      }
      return { courseId, ids: next };
    });
  }

  function handleLockedLessonClick(lessonId: string) {
    setLockedLesson(lessonId);
    setTimeout(() => setLockedLesson(null), 3000);
  }

  async function handleEnroll() {
    setEnrolling(true);
    try {
      const res = await fetch(`/api/courses/${courseId}/enroll`, {
        method: "POST",
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });

      if (res.status === 401) {
        router.push(`/login?enroll=${courseId}`);
        return;
      }

      if (res.ok) {
        toast.success("Enrolled successfully!");
        router.refresh();
        window.location.reload();
      } else {
        const data = await res.json();
        toast.error(data.error || "Failed to enroll");
      }
    } catch {
      toast.error("Failed to enroll");
    } finally {
      setEnrolling(false);
    }
  }

  function handleCopyLink() {
    navigator.clipboard.writeText(window.location.href).then(() => {
      toast.success("Link copied!");
    });
  }

  if (loading) return <SkeletonPreview />;

  if (error || !course) {
    return (
      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-24 text-center">
        <h2 className="text-2xl font-bold text-zinc-900 dark:text-white">Course not found</h2>
        <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">
          This course may be private or no longer available.
        </p>
        <Link
          href="/explore"
          className="mt-6 inline-flex items-center justify-center min-h-[44px] rounded-lg font-medium px-4 py-2 text-sm text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800 hover:bg-indigo-50 dark:hover:bg-indigo-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
        >
          Back to Explore
        </Link>
      </div>
    );
  }

  const isAICourse = !!(course.aiPreferences || course.syllabusStatus);
  const creatorName = course.instructor?.name ?? "Deleted user";
  const creatorLabel = isAICourse
    ? `Created by ${creatorName} with AI`
    : `Created by ${creatorName}`;
  const canEnrollLearner = !permissions?.canEdit && Boolean(permissions?.canEnroll);
  const showMobileEnrollBar = canEnrollLearner;
  const overviewHref = `/courses/${courseId}/overview`;
  const continueHref = progress?.continueLesson
    ? lessonHref(courseId, progress.continueLesson)
    : overviewHref;

  const overviewPrimaryLabel =
    progress && !progress.lastVisitedAt && progress.completedCount === 0
      ? "Start learning"
      : "Continue";

  const hasOverviewPrimaryControl = Boolean(
    isOverview &&
      canOpenLessons &&
      progress &&
      progress.totalCount > 0 &&
      (progress.isComplete || progress.continueLesson)
  );

  const renderOverviewPrimaryControl = () => {
    if (!hasOverviewPrimaryControl || !progress) return null;
    if (progress.isComplete) {
      return (
        <div className="flex items-center justify-center gap-2 rounded-lg border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50 dark:bg-emerald-950/30 px-4 py-3 text-sm font-medium text-emerald-800 dark:text-emerald-200">
          <CheckCircle2
            className="w-5 h-5 text-emerald-500 shrink-0"
            aria-hidden="true"
          />
          <span>Course complete</span>
        </div>
      );
    }
    if (!progress.continueLesson) return null;
    return (
      <Link
        href={lessonHref(courseId, progress.continueLesson)}
        className="flex items-center justify-center w-full min-h-[44px] text-center rounded-lg font-medium px-4 py-2.5 text-sm text-white bg-indigo-600 hover:bg-indigo-500 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-zinc-950"
      >
        {overviewPrimaryLabel}
      </Link>
    );
  };

  return (
    <div>
      <div
        className={`max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 ${
          isOverview ? "py-6 pb-24 lg:py-8 lg:pb-12" : "py-12"
        }`}
      >
        <div className="lg:flex lg:gap-8">
          <div className="flex-1 min-w-0">
            {course.moderationRemovedAt && (
              <div className="mb-4 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/30 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">
                This course was removed from public listing by a moderator.
              </div>
            )}
            <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">
              {course.title}
            </h1>

            <div className="mt-3 flex flex-wrap items-center gap-3">
              <span className="text-sm text-zinc-600 dark:text-zinc-400">
                {creatorLabel}
              </span>
              {course.youtubeMetadata?.skillLevel && (
                <span className="inline-flex items-center text-xs px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300">
                  {course.youtubeMetadata.skillLevel}
                </span>
              )}
              <span className="inline-flex items-center text-xs px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400">
                {course.enrolledCount}{" "}
                {course.enrolledCount === 1 ? "learner" : "learners"} enrolled
              </span>
            </div>

            {isOverview && progress && progress.totalCount > 0 && (
              <div className="mt-6 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-4">
                <CourseProgressBar
                  completedCount={progress.completedCount}
                  totalCount={progress.totalCount}
                  percent={progress.percent}
                  isComplete={progress.isComplete}
                />
                {hasOverviewPrimaryControl && (
                  <div className="lg:hidden">{renderOverviewPrimaryControl()}</div>
                )}
              </div>
            )}

            <p className="mt-6 text-sm text-zinc-700 dark:text-zinc-300 leading-relaxed">
              {course.description}
            </p>

            <div className="mt-8">
              <h2 className="text-lg font-semibold text-zinc-900 dark:text-white mb-4">
                Course syllabus
              </h2>

              {sortedModules.length === 0 ? (
                <p className="text-sm text-zinc-500 dark:text-zinc-400">
                  No modules available yet.
                </p>
              ) : (
                <div className="space-y-2">
                  {sortedModules.map((mod) => {
                    const sortedLessons = [...mod.lessons].sort(
                      (a, b) => a.order - b.order
                    );
                    const expanded = expandedModules.has(mod._id);

                    return (
                      <div
                        key={mod._id}
                        className="border border-zinc-200 dark:border-zinc-800 rounded-lg overflow-hidden"
                      >
                        <button
                          type="button"
                          onClick={() => toggleModule(mod._id)}
                          aria-expanded={expanded}
                          className="w-full min-h-[44px] flex items-center gap-3 px-4 py-3 text-left bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500"
                        >
                          <ChevronIcon expanded={expanded} />
                          <span className="text-sm font-medium text-zinc-900 dark:text-white">
                            {mod.title}
                          </span>
                          <span className="ml-auto text-xs text-zinc-500 dark:text-zinc-400 shrink-0">
                            {mod.lessons.length}{" "}
                            {mod.lessons.length === 1 ? "lesson" : "lessons"}
                          </span>
                        </button>

                        {expanded && (
                          <div className="border-t border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950">
                            {sortedLessons.map((lesson) => {
                              const isDone = completedLessonIds.has(lesson._id);

                              return (
                                <div key={lesson._id} className="relative">
                                  {canOpenLessons ? (
                                    <Link
                                      href={lessonHref(courseId, {
                                        moduleId: mod._id,
                                        lessonId: lesson._id,
                                      })}
                                      className="w-full min-h-[44px] flex items-center gap-3 px-6 py-2.5 text-left text-sm text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-900 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500"
                                    >
                                      {getLessonIcon(lesson.contentType)}
                                      <span className="flex-1 min-w-0 truncate">
                                        {lesson.title}
                                      </span>
                                      {isDone && <LessonDoneMark />}
                                    </Link>
                                  ) : (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          handleLockedLessonClick(lesson._id)
                                        }
                                        className="w-full min-h-[44px] flex items-center gap-3 px-6 py-2.5 text-left text-sm text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-900 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500"
                                      >
                                        {getLessonIcon(lesson.contentType)}
                                        <span className="flex-1 min-w-0 truncate">
                                          {lesson.title}
                                        </span>
                                      </button>
                                      {lockedLesson === lesson._id && (
                                        <span className="absolute right-4 top-1/2 -translate-y-1/2 text-xs text-amber-600 dark:text-amber-400 animate-in fade-in">
                                          Enroll to access this lesson
                                        </span>
                                      )}
                                    </>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="lg:w-72 mt-8 lg:mt-0">
            <div className="lg:sticky lg:top-24 space-y-3">
              {isOverview ? (
                <>
                  {hasOverviewPrimaryControl && (
                    <div className="hidden lg:block">
                      {renderOverviewPrimaryControl()}
                    </div>
                  )}

                  {canEnrollLearner && (
                    <Button
                      variant={hasOverviewPrimaryControl ? "secondary" : "primary"}
                      className="hidden lg:inline-flex items-center justify-center w-full min-h-[44px] py-3"
                      onClick={handleEnroll}
                      disabled={enrolling}
                    >
                      {enrolling ? "Enrolling..." : "Enroll for Free"}
                    </Button>
                  )}

                  {permissions?.canEdit && (
                    <Button
                      variant="secondary"
                      className="w-full min-h-[44px]"
                      onClick={() => setShareOpen(true)}
                    >
                      Share
                    </Button>
                  )}

                  {permissions?.isSharedWith &&
                    !permissions?.canEdit &&
                    !permissions?.isEnrolled && (
                      <p className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 text-center text-xs font-medium text-zinc-600 dark:text-zinc-400">
                        Shared with you · View only
                      </p>
                    )}
                </>
              ) : permissions?.canEdit ? (
                <>
                  <Link
                    href={overviewHref}
                    className="flex items-center justify-center w-full min-h-[44px] text-center rounded-lg font-medium px-4 py-2 text-sm text-white bg-indigo-600 hover:bg-indigo-500 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-zinc-950"
                  >
                    Open course
                  </Link>
                  <Button
                    variant="secondary"
                    className="w-full min-h-[44px]"
                    onClick={() => setShareOpen(true)}
                  >
                    Share
                  </Button>
                </>
              ) : permissions?.isEnrolled ? (
                <Link
                  href={continueHref}
                  className="flex items-center justify-center w-full min-h-[44px] text-center rounded-lg font-medium px-4 py-2 text-sm text-white bg-indigo-600 hover:bg-indigo-500 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-zinc-950"
                >
                  Continue Learning
                </Link>
              ) : canEnrollLearner ? (
                <Button
                  variant="primary"
                  className="hidden lg:inline-flex items-center justify-center w-full min-h-[44px] py-3"
                  onClick={handleEnroll}
                  disabled={enrolling}
                >
                  {enrolling ? "Enrolling..." : "Enroll for Free"}
                </Button>
              ) : permissions?.isSharedWith ? (
                <p className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 px-3 py-2 text-center text-xs font-medium text-zinc-600 dark:text-zinc-400">
                  Shared with you · View only
                </p>
              ) : null}

              <Button
                variant="secondary"
                className="w-full min-h-[44px]"
                onClick={handleCopyLink}
              >
                Copy link
              </Button>

              {!permissions?.canEdit && (
                <button
                  type="button"
                  onClick={() => setReportOpen(true)}
                  className="w-full min-h-[44px] py-2 text-xs text-zinc-500 dark:text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
                >
                  Report this course
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {showMobileEnrollBar && (
        // The overview has the floating tutor button in this corner
        <div
          className={`lg:hidden sticky bottom-[var(--bottom-nav-h,0px)] p-4 bg-white dark:bg-zinc-900 border-t border-zinc-200 dark:border-zinc-800 z-40 ${
            isOverview ? "pr-28" : ""
          }`}
        >
          <Button
            variant="primary"
            className="w-full min-h-[44px] py-3"
            onClick={handleEnroll}
            disabled={enrolling}
          >
            {enrolling ? "Enrolling..." : "Enroll for Free"}
          </Button>
        </div>
      )}

      <ReportDialog
        courseId={courseId}
        open={reportOpen}
        onClose={() => setReportOpen(false)}
      />

      {permissions?.canEdit && (
        <ShareDialog
          courseId={courseId}
          courseTitle={course.title}
          currentAccessLevel={course.accessLevel as "restricted" | "unlisted" | "published"}
          open={shareOpen}
          onClose={() => setShareOpen(false)}
          onAccessLevelChange={(level) =>
            setCourse((prev) => (prev ? { ...prev, accessLevel: level } : prev))
          }
        />
      )}
    </div>
  );
}
