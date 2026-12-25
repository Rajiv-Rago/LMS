"use client";

import { useEffect, useState, useRef, useCallback, useMemo, use } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ArrowRight, CheckCircle2, ChevronDown, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import MarkdownContent, { slugify } from "@/components/ui/MarkdownContent";
import YouTubeVideoPicker from "@/components/lesson/YouTubeVideoPicker";
import ContentGenerationSkeleton from "@/components/lesson/ContentGenerationSkeleton";
import LessonActions from "@/components/lesson/LessonActions";
import LearningResources from "@/components/lesson/LearningResources";
import { LessonDoneMark } from "@/components/course/CourseProgressBar";
import Dialog from "@/components/ui/Dialog";
import type { LearningResource } from "@/lib/ai/services/learningResources";
import FeedbackSection from "@/components/lesson/FeedbackSection";
import Button from "@/components/ui/Button";
import { Skeleton, SkeletonText } from "@/components/ui/Skeleton";
import { useTutorFocus } from "@/components/tutor/FloatingTutor";
import { useToast } from "@/lib/hooks/useToast";
import {
  lessonHref,
  updateLessonProgress,
  useCourseProgress,
} from "@/lib/hooks/useCourseProgress";
import { useBreadcrumbs } from "@/components/nav/breadcrumbs";

interface YouTubeMetadata {
  videoId: string;
  channelName: string;
  channelId: string;
  thumbnailUrl: string;
  viewCount?: number;
  publishedAt?: string;
  videoDuration?: string;
}

interface Lesson {
  _id: string;
  title: string;
  contentType: "text" | "video" | "file";
  content: string;
  videoUrl?: string;
  fileUrl?: string;
  isPublished: boolean;
  aiContext?: string;
  generationStatus?: "skeleton" | "generating" | "completed" | "failed";
  lessonOutline?: string;
  keyTakeaways?: string[];
  learningResources?: LearningResource[];
  sources?: { title: string; url: string }[];
  youtubeMetadata?: YouTubeMetadata;
}

interface Permissions {
  canEdit: boolean;
  isSharedWith: boolean;
}

interface ModuleLesson {
  _id: string;
  title: string;
  isPublished?: boolean;
}

interface ModuleData {
  _id: string;
  title: string;
  isPublished?: boolean;
  lessons: ModuleLesson[];
}

function lessonHasContent(lesson: Lesson, generating: boolean): boolean {
  if (generating || lesson.generationStatus === "generating") return false;
  if (lesson.contentType === "video") {
    return Boolean(lesson.videoUrl?.trim() || lesson.content?.trim());
  }
  if (lesson.contentType === "file") {
    return Boolean(lesson.fileUrl?.trim() || lesson.content?.trim());
  }
  if (lesson.generationStatus === "skeleton") return false;
  return Boolean(lesson.content?.trim());
}

export default function LessonDetailPage({
  params,
}: {
  params: Promise<{ id: string; moduleId: string; lessonId: string }>;
}) {
  const { id, moduleId, lessonId } = use(params);
  const router = useRouter();
  const [lesson, setLesson] = useState<Lesson | null>(null);
  useTutorFocus(lesson?._id === lessonId ? lesson.title : undefined);
  const [permissions, setPermissions] = useState<Permissions | null>(null);
  const [isOwnedCourse, setIsOwnedCourse] = useState(false);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [saveError, setSaveError] = useState("");
  const [modules, setModules] = useState<ModuleData[]>([]);
  const [modulesLoadedCourseId, setModulesLoadedCourseId] = useState<string | null>(null);
  const [moduleNavOpen, setModuleNavOpen] = useState(false);
  const [moduleNavHidden, setModuleNavHidden] = useState(false);
  const [moduleNavWidth, setModuleNavWidth] = useState(208);
  const [activeHeading, setActiveHeading] = useState("");
  const [formData, setFormData] = useState({
    title: "",
    contentType: "text" as "text" | "video" | "file",
    content: "",
    videoUrl: "",
    fileUrl: "",
    aiContext: "",
  });

  // AI generation state
  const [generating, setGenerating] = useState(false);
  const [streamedContent, setStreamedContent] = useState("");
  const [genError, setGenError] = useState("");
  const [genCorrelationId, setGenCorrelationId] = useState("");
  const [showFeedback, setShowFeedback] = useState(false);
  const [refreshingResources, setRefreshingResources] = useState(false);
  const resourceRefreshRef = useRef(false);
  const resourceSearchTriedRef = useRef<string | null>(null);
  const [resourceError, setResourceError] = useState("");
  const [showVideoPicker, setShowVideoPicker] = useState(false);
  const [swapping, setSwapping] = useState(false);
  const [creditsRemaining, setCreditsRemaining] = useState(0);
  const [undoAvailable, setUndoAvailable] = useState(false);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoGenTriedRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const toast = useToast();

  // Lesson progress state
  const lessonKey = `${id}:${moduleId}:${lessonId}`;
  const activeLessonKeyRef = useRef(lessonKey);
  const {
    progress,
    setProgress,
    loading: progressLoading,
  } = useCourseProgress(id);
  const visitedLessonKeyRef = useRef<string | null>(null);
  const savingProgressKeyRef = useRef<string | null>(null);
  const [savingProgressKey, setSavingProgressKey] = useState<string | null>(null);
  const progressSeqRef = useRef(0);
  const markDoneButtonRef = useRef<HTMLButtonElement | null>(null);
  const undoButtonRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocusTargetRef = useRef<{
    key: string;
    target: "done" | "undo";
  } | null>(null);
  const [statusAnnouncement, setStatusAnnouncement] = useState<{
    key: string;
    message: string;
  } | null>(null);

  useEffect(() => {
    activeLessonKeyRef.current = lessonKey;
    if (pendingFocusTargetRef.current?.key !== lessonKey) {
      pendingFocusTargetRef.current = null;
    }
  }, [lessonKey]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    };
  }, []);

  const fetchLesson = useCallback(async () => {
    const requestKey = `${id}:${moduleId}:${lessonId}`;
    try {
      const res = await fetch(
        `/api/courses/${id}/modules/${moduleId}/lessons/${lessonId}`
      );
      if (activeLessonKeyRef.current !== requestKey) return;
      if (!res.ok) {
        router.push(`/courses/${id}/overview`);
        return;
      }
      const data = await res.json();
      if (activeLessonKeyRef.current !== requestKey) return;
      setLesson(data.lesson);
      setPermissions(data.permissions);
      setIsOwnedCourse(!!data.isOwnedCourse);
      setFormData({
        title: data.lesson.title,
        contentType: data.lesson.contentType,
        content: data.lesson.content || "",
        videoUrl: data.lesson.videoUrl || "",
        fileUrl: data.lesson.fileUrl || "",
        aiContext: data.lesson.aiContext || "",
      });
    } catch {
      /* ignore */
    } finally {
      if (activeLessonKeyRef.current === requestKey) {
        setLoading(false);
      }
    }
  }, [id, moduleId, lessonId, router]);

  useEffect(() => {
    fetchLesson();
  }, [fetchLesson]);

  // A request can outlive its tab or be terminated by the host. Refresh remote
  // generation state so completion or an expired lease unlocks recovery.
  useEffect(() => {
    if (lesson?.generationStatus !== "generating" || generating) return;
    const timer = setInterval(() => { void fetchLesson(); }, 5000);
    return () => clearInterval(timer);
  }, [lesson?.generationStatus, generating, fetchLesson]);

  // Fetch modules for sidebar navigation
  useEffect(() => {
    let active = true;
    async function fetchModules() {
      try {
        const res = await fetch(`/api/courses/${id}/modules`);
        if (active && res.ok) {
          const data = await res.json();
          setModules(data.modules || []);
        }
      } catch {
        /* ignore */
      } finally {
        if (active) setModulesLoadedCourseId(id);
      }
    }
    fetchModules();
    return () => {
      active = false;
    };
  }, [id]);

  // Fetch AI credits when permissions are available
  useEffect(() => {
    if (!permissions?.canEdit) return;

    fetch("/api/ai/credits")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data && "remaining" in data) setCreditsRemaining(data.remaining === null ? Infinity : data.remaining);
      })
      .catch(() => {});
  }, [isOwnedCourse, permissions]);

  const patchLesson = async (body: Record<string, unknown>) => {
    const res = await fetch(
      `/api/courses/${id}/modules/${moduleId}/lessons/${lessonId}`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify(body),
      }
    );
    if (res.ok) {
      const data = await res.json();
      setLesson(data.lesson);
    }
    return res;
  };

  const openEditor = () => {
    if (lesson) {
      setFormData({
        title: lesson.title,
        contentType: lesson.contentType,
        content: lesson.content || "",
        videoUrl: lesson.videoUrl || "",
        fileUrl: lesson.fileUrl || "",
        aiContext: lesson.aiContext || "",
      });
    }
    setSaveError("");
    setEditing(true);
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError("");
    try {
      const res = await patchLesson(formData);
      if (res.ok) {
        setEditing(false);
        toast.success("Lesson saved");
      } else {
        const data = await res.json().catch(() => null);
        const message =
          (typeof data?.error === "string" && data.error.trim()) ||
          "Failed to save lesson. Please try again.";
        setSaveError(message);
      }
    } catch {
      setSaveError(
        "Could not save lesson. Check your connection and try again."
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!confirm("Are you sure you want to delete this lesson?")) return;

    try {
      const res = await fetch(
        `/api/courses/${id}/modules/${moduleId}/lessons/${lessonId}`,
        {
          method: "DELETE",
          headers: { "X-Requested-With": "XMLHttpRequest" },
        }
      );

      if (res.ok) {
        router.push(`/courses/${id}/overview`);
      }
    } catch {
      /* ignore */
    }
  };

  const handleGenerate = async (withFeedback?: string) => {
    setGenError("");
    setGenCorrelationId("");
    setStreamedContent("");

    const payload: Record<string, string> = {};
    if (withFeedback) payload.feedback = withFeedback;

    if (generating || swapping || resourceRefreshRef.current || lesson?.generationStatus === "generating") return;
    setGenerating(true);

    const abort = new AbortController();
    abortRef.current = abort;

    try {
      const res = await fetch(
        `/api/courses/ai/${id}/lessons/${lessonId}/generate`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Requested-With": "XMLHttpRequest",
          },
          body: JSON.stringify(payload),
          signal: abort.signal,
        }
      );

      if (res.status === 429) {
        setCreditsRemaining(0);
        toast.error("No credits left -- resets tomorrow");
        setGenerating(false);
        return;
      }

      if (res.status === 409) {
        toast.info("This lesson is already being generated");
        await fetchLesson();
        setGenerating(false);
        return;
      }

      const rateLimitHeader = res.headers.get("X-RateLimit-Remaining");
      if (rateLimitHeader != null) {
        setCreditsRemaining(Number(rateLimitHeader));
      }

      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        toast.error("Generation failed. Try again later.");
        setGenError(data.error || "Generation request failed");
        if (data.correlationId) setGenCorrelationId(data.correlationId);
        setGenerating(false);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let receivedTerminalEvent = false;
      let eventType = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (line.startsWith("event: ")) {
            eventType = line.slice(7);
          } else if (line.startsWith("data: ") && eventType) {
            try {
              const data = JSON.parse(line.slice(6));

              if (eventType === "chunk") {
                setStreamedContent((prev) => prev + data.text);
              } else if (eventType === "done") {
                receivedTerminalEvent = true;
                await fetchLesson();
                if (rateLimitHeader === null) setCreditsRemaining((prev) => Math.max(0, prev - 1));
                setUndoAvailable(true);
                if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
                undoTimerRef.current = setTimeout(() => setUndoAvailable(false), 30000);
                setGenerating(false);
                setStreamedContent("");
              } else if (eventType === "error") {
                receivedTerminalEvent = true;
                const msg = data.message || "Generation failed";
                toast.error(msg);
                setGenError(msg);
                if (data.correlationId) setGenCorrelationId(data.correlationId);
                setGenerating(false);
                setStreamedContent("");
                await fetchLesson();
              }
            } catch {
              // ignore malformed JSON
            }
            eventType = "";
          }
        }
      }

      if (!receivedTerminalEvent && !abort.signal.aborted) {
        await fetchLesson();
        setGenerating(false);
        setStreamedContent("");
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      toast.error("Failed to start generation");
      setGenError("The connection was interrupted. Please retry generating this lesson.");
      await fetchLesson();
      setGenerating(false);
      setStreamedContent("");
    }
  };

  // Reset auto-gen flag when navigating to a different lesson
  useEffect(() => {
    autoGenTriedRef.current = false;
  }, [lessonId]);

  // Auto-trigger generation for skeleton AI lessons on first load
  useEffect(() => {
    if (loading || !lesson) return;
    if (autoGenTriedRef.current) return;
    if (generating || swapping || genError) return;

    const canGenerateNow = isOwnedCourse && permissions?.canEdit;
    const isAITextLesson = lesson.contentType === "text" && isOwnedCourse;
    const needsGeneration =
      isAITextLesson &&
      canGenerateNow &&
      lesson.generationStatus !== "generating" &&
      lesson.generationStatus !== "completed" &&
      lesson.generationStatus !== "failed" &&
      !lesson.content;

    if (needsGeneration) {
      autoGenTriedRef.current = true;
      handleGenerate();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, lesson, permissions, isOwnedCourse, generating, swapping, genError]);

  const handleUndo = async () => {
    try {
      const res = await fetch(
        `/api/courses/ai/${id}/lessons/${lessonId}/revert`,
        {
          method: "POST",
          headers: { "X-Requested-With": "XMLHttpRequest" },
        }
      );
      if (res.ok) {
        await fetchLesson();
        setUndoAvailable(false);
        if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
        toast.success("Lesson reverted");
      } else {
        toast.error(
          "Failed to revert. The previous version may no longer be available."
        );
      }
    } catch {
      toast.error(
        "Failed to revert. The previous version may no longer be available."
      );
    }
  };

  const handleSelectVideo = async (video: {
    videoId: string;
    title: string;
    channelName: string;
    channelId: string;
    thumbnailUrl: string;
    duration: string;
  }) => {
    if (swapping || generating || resourceRefreshRef.current || lesson?.generationStatus === "generating") return;
    setSwapping(true);
    try {
      const res = await patchLesson({
        contentType: "video",
        videoUrl: `https://www.youtube.com/embed/${video.videoId}`,
        content: video.title,
        youtubeMetadata: {
          videoId: video.videoId,
          channelName: video.channelName,
          channelId: video.channelId,
          thumbnailUrl: video.thumbnailUrl,
          videoDuration: video.duration,
        },
      });
      if (res.ok) { setShowVideoPicker(false); setUndoAvailable(false); }
      else toast.error("Could not replace the lesson. Please try again.");
    } catch {
      toast.error("Could not replace the lesson. Please try again.");
    } finally {
      setSwapping(false);
    }
  };

  const handleConvertToText = async () => {
    if (swapping || generating || resourceRefreshRef.current || lesson?.generationStatus === "generating") return;
    setSwapping(true);
    try {
      const res = await patchLesson({
        contentType: "text",
        videoUrl: null,
        content: "",
        youtubeMetadata: null,
      });
      if (res.ok) { autoGenTriedRef.current = false; setGenError(""); setUndoAvailable(false); }
      else toast.error("Could not replace the lesson. Please try again.");
    } catch {
      toast.error("Could not replace the lesson. Please try again.");
    } finally {
      setSwapping(false);
    }
  };

  const handleRefreshResources = useCallback(async () => {
    if (resourceRefreshRef.current || generating || swapping) return;
    resourceRefreshRef.current = true;
    setRefreshingResources(true);
    setResourceError("");
    try {
      const res = await fetch(`/api/courses/ai/${id}/lessons/${lessonId}/resources`, {
        method: "POST", headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      const remaining = res.headers.get("X-RateLimit-Remaining");
      if (remaining !== null) setCreditsRemaining(Number(remaining));
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Could not find resources.");
      setLesson(previous => previous ? { ...previous, learningResources: data.learningResources } : previous);
    } catch (error) {
      setResourceError(error instanceof Error ? error.message : "Could not find resources. Please retry.");
      fetch("/api/ai/credits").then(res => res.json()).then(data => {
        if ("remaining" in data) setCreditsRemaining(data.remaining === null ? Infinity : data.remaining);
      }).catch(() => {});
    } finally {
      resourceRefreshRef.current = false;
      setRefreshingResources(false);
    }
  }, [id, lessonId, generating, swapping]);

  useEffect(() => {
    if (!lesson || lesson._id !== lessonId || lesson.learningResources?.length || generating || swapping || lesson.generationStatus === "generating" || lesson.generationStatus === "skeleton") return;
    if (!permissions?.canEdit) return;
    if (resourceSearchTriedRef.current === lessonId) return;
    resourceSearchTriedRef.current = lessonId;
    void handleRefreshResources();
  }, [lesson, lessonId, permissions, generating, swapping, handleRefreshResources]);

  const currentModule = modules.find((m) => m._id === moduleId);
  const modulesLoaded = modulesLoadedCourseId === id;
  const isModuleDraft = currentModule?.isPublished === false;
  const waitingForModuleCheck = Boolean(permissions?.canEdit) && !modulesLoaded;
  const isCurrentLessonPublished = Boolean(
    lesson && lesson._id === lessonId && lesson.isPublished !== false
  );
  const isPublishedForProgress =
    isCurrentLessonPublished && !isModuleDraft && !waitingForModuleCheck;

  // Report a visit once per opened published lesson, after it has loaded.
  useEffect(() => {
    if (!isPublishedForProgress) return;
    if (visitedLessonKeyRef.current === lessonKey) return;

    visitedLessonKeyRef.current = lessonKey;
    const requestKey = lessonKey;
    const seqAtStart = progressSeqRef.current;

    void updateLessonProgress(id, moduleId, lessonId, { visited: true }).then(
      (result) => {
        if (!result.ok) return;
        if (activeLessonKeyRef.current !== requestKey) return;
        if (progressSeqRef.current !== seqAtStart) return;
        if (savingProgressKeyRef.current === requestKey) return;
        setProgress(result.data.progress);
      }
    );
  }, [id, moduleId, lessonId, lessonKey, isPublishedForProgress, setProgress]);

  const handleSetLessonDone = async (nextDone: boolean) => {
    if (savingProgressKeyRef.current === lessonKey) return;

    const requestKey = lessonKey;
    const oldButton = nextDone
      ? markDoneButtonRef.current
      : undoButtonRef.current;
    savingProgressKeyRef.current = requestKey;
    setSavingProgressKey(requestKey);
    const seq = ++progressSeqRef.current;

    const result = await updateLessonProgress(id, moduleId, lessonId, {
      done: nextDone,
    });

    if (savingProgressKeyRef.current === requestKey) {
      savingProgressKeyRef.current = null;
      setSavingProgressKey(null);
    }

    if (activeLessonKeyRef.current !== requestKey || progressSeqRef.current !== seq) {
      return;
    }

    if (!result.ok) {
      toast.error(result.error);
      return;
    }

    const active = document.activeElement;
    if (active === oldButton || active === document.body || active === null) {
      pendingFocusTargetRef.current = {
        key: requestKey,
        target: result.data.done ? "undo" : "done",
      };
    } else {
      pendingFocusTargetRef.current = null;
    }

    setProgress(result.data.progress);
    setStatusAnnouncement({
      key: requestKey,
      message: result.data.done
        ? "Lesson marked as done."
        : "Lesson marked as not done.",
    });
  };

  const completedLessonIds = useMemo(
    () => new Set(progress?.completedLessonIds ?? []),
    [progress?.completedLessonIds]
  );

  const isLessonDone = completedLessonIds.has(lessonId);

  // Move focus to the replacement button after Mark as done <-> Undo swap,
  // only when focus was on the old button or lost to <body>.
  useEffect(() => {
    const pending = pendingFocusTargetRef.current;
    if (!pending || pending.key !== lessonKey || progressLoading) return;
    if (pending.target === "undo" && isLessonDone && undoButtonRef.current) {
      pendingFocusTargetRef.current = null;
      undoButtonRef.current.focus();
    } else if (
      pending.target === "done" &&
      !isLessonDone &&
      markDoneButtonRef.current
    ) {
      pendingFocusTargetRef.current = null;
      markDoneButtonRef.current.focus();
    }
  }, [isLessonDone, progressLoading, lessonKey]);

  // Prev/next across the whole course, in module order
  const flatLessons = modules.flatMap((m) =>
    m.lessons.map((l) => ({ ...l, moduleId: m._id }))
  );
  const lessonIndex = flatLessons.findIndex((l) => l._id === lessonId);
  const prevLesson = lessonIndex > 0 ? flatLessons[lessonIndex - 1] : null;
  const nextLesson =
    lessonIndex >= 0 && lessonIndex < flatLessons.length - 1
      ? flatLessons[lessonIndex + 1]
      : null;

  useBreadcrumbs(
    currentModule && lesson
      ? [
          { label: currentModule.title, href: `/courses/${id}/overview` },
          { label: lesson.title },
        ]
      : []
  );

  // "On this page" TOC: parse h2/h3 from the raw markdown; ids match the
  // slugified headings MarkdownContent renders.
  const tocItems = useMemo(() => {
    const items: { id: string; text: string; level: number }[] = [];
    let inCodeBlock = false;
    for (const line of (lesson?.content || "").split("\n")) {
      if (/^\s*```/.test(line)) {
        inCodeBlock = !inCodeBlock;
        continue;
      }
      if (inCodeBlock) continue;
      const match = /^(#{2,3})\s+(.+)/.exec(line);
      if (!match) continue;
      const text = match[2]
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/[*_`~]/g, "")
        .trim();
      items.push({ id: slugify(text), text, level: match[1].length });
    }
    return items;
  }, [lesson?.content]);

  // Scrollspy: highlight the TOC entry whose heading is near the viewport top
  useEffect(() => {
    if (!tocItems.length || !("IntersectionObserver" in window)) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setActiveHeading(entry.target.id);
            break;
          }
        }
      },
      { rootMargin: "0% 0% -80% 0%" }
    );
    for (const item of tocItems) {
      const el = document.getElementById(item.id);
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
  }, [tocItems]);

  const startModuleNavResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const left = (
      e.currentTarget.parentElement as HTMLElement
    ).getBoundingClientRect().left;
    const move = (ev: PointerEvent) =>
      setModuleNavWidth(Math.min(360, Math.max(160, ev.clientX - left)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  if (loading) {
    return (
      <div className="max-w-7xl mx-auto space-y-6">
        <Skeleton className="h-4 w-24" />
        <div className="flex flex-col xl:flex-row gap-6">
          <div className="hidden xl:block w-52 shrink-0 rounded-lg border border-zinc-200 dark:border-zinc-800 p-4 space-y-2">
            <Skeleton className="h-6 w-32" />
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-8 w-full" />
            ))}
          </div>
          <div className="flex-1 bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-6 space-y-6">
            <div className="space-y-2">
              <Skeleton className="h-8 w-2/3" />
              <Skeleton className="h-4 w-24" />
            </div>
            <SkeletonText lines={8} />
          </div>
        </div>
      </div>
    );
  }

  if (!lesson) return null;

  const canGenerate = isOwnedCourse && permissions?.canEdit;
  const canFeedback = isOwnedCourse && !!permissions?.canEdit;
  const isSkeleton =
    lesson.contentType === "text" &&
    (lesson.generationStatus === "skeleton" || (!lesson.content?.trim() && isOwnedCourse));
  const isCompleted = lesson.generationStatus === "completed";
  const isFailed = lesson.generationStatus === "failed";
  const isAITextLesson = lesson.contentType === "text" && isOwnedCourse;

  const canMarkProgress =
    isPublishedForProgress && lessonHasContent(lesson, generating);
  const isSavingProgress = savingProgressKey === lessonKey;

  const renderModuleLessonList = () => {
    if (!currentModule) return null;
    return (
      <ul className="space-y-1">
        {currentModule.lessons.map((l) => (
          <li key={l._id}>
            <Link
              href={`/courses/${id}/modules/${moduleId}/lessons/${l._id}`}
              className={`px-3 py-2 text-sm rounded-md min-h-[44px] flex items-center justify-between gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 ${
                l._id === lessonId
                  ? "bg-indigo-50 dark:bg-indigo-900/50 text-indigo-700 dark:text-indigo-200 font-medium"
                  : "text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              }`}
            >
              <span className="truncate">{l.title}</span>
              {completedLessonIds.has(l._id) && <LessonDoneMark />}
            </Link>
          </li>
        ))}
      </ul>
    );
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6 pb-20 lg:pb-8">
      <div>
        <Link
          href={`/courses/${id}/overview`}
          className="text-xs text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
        >
          &larr; Back to course
        </Link>
      </div>

      <div className="flex flex-col xl:flex-row gap-6">
        {/* Module sidebar - collapsed dropdown (mobile & narrow desktop) */}
        {currentModule && (
          <div className="xl:hidden">
            <button
              onClick={() => setModuleNavOpen(!moduleNavOpen)}
              className="w-full flex items-center justify-between min-h-[44px] px-4 py-2 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-sm font-medium text-zinc-900 dark:text-white"
            >
              <span className="truncate">{currentModule.title}</span>
              <ChevronDown
                className={`w-4 h-4 shrink-0 ml-2 text-zinc-500 transition-transform ${
                  moduleNavOpen ? "rotate-180" : ""
                }`}
              />
            </button>
            {moduleNavOpen && (
              <div className="mt-2 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3">
                {renderModuleLessonList()}
              </div>
            )}
          </div>
        )}

        {/* Module sidebar - desktop */}
        {currentModule && !moduleNavHidden && (
          <div
            className="hidden xl:block shrink-0 relative"
            style={{ width: moduleNavWidth }}
          >
            <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-3 sticky top-16">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-white truncate">
                  {currentModule.title}
                </h3>
                <button
                  onClick={() => setModuleNavHidden(true)}
                  className="shrink-0 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300"
                  aria-label="Hide lesson list"
                >
                  <PanelLeftClose className="w-4 h-4" />
                </button>
              </div>
              {renderModuleLessonList()}
            </div>
            {/* Resize handle */}
            <div
              onPointerDown={startModuleNavResize}
              className="absolute inset-y-0 -right-2 w-2 cursor-col-resize hover:bg-indigo-400/40"
              aria-hidden="true"
            />
          </div>
        )}

        {/* Reopen button when lesson list is hidden on desktop */}
        {currentModule && moduleNavHidden && (
          <div className="hidden xl:block shrink-0">
            <button
              onClick={() => setModuleNavHidden(false)}
              className="sticky top-16 flex items-center justify-center h-9 w-9 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
              aria-label="Show lesson list"
            >
              <PanelLeftOpen className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Content area */}
        <div className="flex-1 min-w-0">
          <div className="bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-4 sm:p-6">
            {editing && permissions?.canEdit ? (
              <div className="space-y-4">
                <fieldset
                  disabled={saving}
                  className="space-y-4 disabled:opacity-70"
                >
                  <div>
                    <label
                      htmlFor="lesson-title"
                      className="block text-sm font-medium text-zinc-700 dark:text-zinc-300"
                    >
                      Title
                    </label>
                    <input
                      id="lesson-title"
                      type="text"
                      value={formData.title}
                      onChange={(e) =>
                        setFormData({ ...formData, title: e.target.value })
                      }
                      className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="lesson-content-type"
                      className="block text-sm font-medium text-zinc-700 dark:text-zinc-300"
                    >
                      Content Type
                    </label>
                    <select
                      id="lesson-content-type"
                      value={formData.contentType}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          contentType: e.target.value as "text" | "video" | "file",
                        })
                      }
                      className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white"
                    >
                      <option value="text">Text</option>
                      <option value="video">Video</option>
                      <option value="file">File</option>
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="lesson-content"
                      className="block text-sm font-medium text-zinc-700 dark:text-zinc-300"
                    >
                      Content
                    </label>
                    <textarea
                      id="lesson-content"
                      rows={10}
                      value={formData.content}
                      onChange={(e) =>
                        setFormData({ ...formData, content: e.target.value })
                      }
                      className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white font-mono text-sm"
                      placeholder="Enter lesson content (supports markdown)"
                    />
                  </div>

                  {formData.contentType === "video" && (
                    <div>
                      <label
                        htmlFor="lesson-video-url"
                        className="block text-sm font-medium text-zinc-700 dark:text-zinc-300"
                      >
                        Video URL
                      </label>
                      <input
                        id="lesson-video-url"
                        type="url"
                        value={formData.videoUrl}
                        onChange={(e) =>
                          setFormData({ ...formData, videoUrl: e.target.value })
                        }
                        className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white"
                        placeholder="https://youtube.com/watch?v=..."
                      />
                    </div>
                  )}

                  {formData.contentType === "file" && (
                    <div>
                      <label
                        htmlFor="lesson-file-url"
                        className="block text-sm font-medium text-zinc-700 dark:text-zinc-300"
                      >
                        File URL
                      </label>
                      <input
                        id="lesson-file-url"
                        type="url"
                        value={formData.fileUrl}
                        onChange={(e) =>
                          setFormData({ ...formData, fileUrl: e.target.value })
                        }
                        className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white"
                        placeholder="https://example.com/file.pdf"
                      />
                    </div>
                  )}

                  <div>
                    <label
                      htmlFor="lesson-ai-context"
                      className="block text-sm font-medium text-zinc-700 dark:text-zinc-300"
                    >
                      AI Context (for AI Tutor)
                    </label>
                    <textarea
                      id="lesson-ai-context"
                      rows={3}
                      value={formData.aiContext}
                      onChange={(e) =>
                        setFormData({ ...formData, aiContext: e.target.value })
                      }
                      className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white"
                      placeholder="Additional context for the AI tutor about this lesson..."
                    />
                  </div>
                </fieldset>

                {saveError && (
                  <div
                    role="alert"
                    className="rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 px-4 py-3 text-sm text-red-700 dark:text-red-300"
                  >
                    {saveError}
                  </div>
                )}

                <div className="flex flex-col sm:flex-row gap-2">
                  <Button
                    type="button"
                    onClick={handleSave}
                    aria-disabled={saving}
                    className={
                      saving
                        ? "opacity-50 cursor-not-allowed hover:bg-indigo-600"
                        : undefined
                    }
                  >
                    {saving ? "Saving..." : "Save Changes"}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => {
                      setSaveError("");
                      setEditing(false);
                    }}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <div className="flex items-start justify-between gap-4 mb-6">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">
                        {lesson.title}
                      </h1>
                      {!lesson.isPublished && (
                        <span className="px-2 py-1 text-xs bg-yellow-100 dark:bg-yellow-900/50 text-yellow-700 dark:text-yellow-300 rounded">
                          Draft
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400 capitalize">
                      {lesson.contentType} content
                    </p>
                  </div>
                      <LessonActions
                        disabled={generating || swapping || refreshingResources || lesson.generationStatus === "generating"}
                        actions={[
                          ...(permissions?.canEdit ? [{ label: "Edit", onSelect: openEditor }, { label: "Delete", onSelect: handleDelete }] : []),
                          ...(canFeedback && isAITextLesson && (isCompleted || isFailed) ? [{ label: "Improve this lesson", onSelect: () => setShowFeedback(true) }] : []),
                          ...(permissions?.canEdit && isOwnedCourse && lesson.contentType === "text" ? [{ label: "Replace with YouTube video", onSelect: () => setShowVideoPicker(true) }] : []),
                          ...(permissions?.canEdit && isOwnedCourse && lesson.contentType === "video" ? [{ label: "Replace with AI text", onSelect: handleConvertToText }] : []),
                        ]}
                      />

                </div>

                {/* Streaming content or skeleton */}
                {!generating && lesson.generationStatus === "generating" && (
                  <p role="status" className="mb-4 text-sm text-zinc-600 dark:text-zinc-400">
                    Generating lesson content. This page will update automatically.
                  </p>
                )}
                {canGenerate && isAITextLesson && !generating && lesson.generationStatus !== "generating" && !genError && (isFailed || !lesson.content?.trim()) && (
                  <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-4 dark:border-amber-800 dark:bg-amber-900/20">
                    <p className="mb-3 text-sm text-zinc-700 dark:text-zinc-300">
                      {isFailed ? "The previous generation did not finish. You can retry or choose another lesson format from the menu." : "This lesson does not have text content yet."}
                    </p>
                    <Button onClick={() => handleGenerate()}>
                      {isFailed ? "Retry generation" : "Generate lesson content"}
                    </Button>
                  </div>
                )}
                {generating && (
                  streamedContent
                    ? <MarkdownContent content={streamedContent.replace(/^#[^\n]*\n+/, "")} />
                    : <ContentGenerationSkeleton />
                )}

                {/* Generation error */}
                {genError && (
                  <div className="mb-4 rounded-lg bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 px-4 py-3">
                    <div className="flex items-center justify-between">
                      <div>
                        <span className="text-sm text-red-700 dark:text-red-300">
                          {genError}
                        </span>
                        {genCorrelationId && (
                          <p className="text-xs text-red-400 dark:text-red-500 mt-1 font-mono">
                            Reference: {genCorrelationId}
                          </p>
                        )}
                      </div>
                      {canFeedback && !generating && lesson.generationStatus !== "generating" && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            setGenError("");
                            handleGenerate();
                          }}
                          className="ml-4 text-red-700 dark:text-red-300"
                        >
                          Retry
                        </Button>
                      )}
                    </div>
                  </div>
                )}

                {/* Skeleton state: outline placeholder while auto-generation kicks off */}
                {canGenerate && isSkeleton && !generating && lesson.lessonOutline && (
                  <div className="rounded-lg bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200 dark:border-zinc-700 p-4">
                    <h3 className="text-sm font-semibold text-zinc-900 dark:text-white mb-2">
                      Lesson Outline
                    </h3>
                    <p className="text-sm text-zinc-700 dark:text-zinc-300 whitespace-pre-wrap">
                      {lesson.lessonOutline}
                    </p>
                  </div>
                )}

                {/* Content display (for completed or content-having lessons) */}
                {!isSkeleton && !generating && (
                  <>
                    {/* Video */}
                    {lesson.contentType === "video" && lesson.videoUrl && (
                      <div className="mb-6">
                        <div className="aspect-video bg-black rounded-lg overflow-hidden">
                          <iframe
                            src={lesson.videoUrl.replace("watch?v=", "embed/")}
                            className="w-full h-full"
                            allowFullScreen
                          />
                        </div>
                        {lesson.youtubeMetadata && (
                          <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-zinc-500 dark:text-zinc-400">
                            <span className="font-medium text-zinc-700 dark:text-zinc-300">
                              {lesson.youtubeMetadata.channelName}
                            </span>
                            {lesson.youtubeMetadata.viewCount != null && (
                              <span>
                                {lesson.youtubeMetadata.viewCount.toLocaleString()} views
                              </span>
                            )}
                            {lesson.youtubeMetadata.videoDuration && (
                              <span>{lesson.youtubeMetadata.videoDuration}</span>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {/* File */}
                    {lesson.contentType === "file" && lesson.fileUrl && (
                      <div className="mb-6">
                        <a
                          href={lesson.fileUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-indigo-600 bg-indigo-50 dark:bg-indigo-900/20 rounded-lg hover:bg-indigo-100 dark:hover:bg-indigo-900/40"
                        >
                          Download File
                        </a>
                      </div>
                    )}

                    {/* Content */}
                    {lesson.content && (
                      <MarkdownContent
                        sources={lesson.sources}
                        content={lesson.content.replace(/^#[^\n]*\n+/, "")}
                        className={generating ? "opacity-50" : ""}
                      />
                    )}

                    {/* Key Takeaways */}
                    {lesson.keyTakeaways && lesson.keyTakeaways.length > 0 && (
                      <div className="mt-6 bg-indigo-50 dark:bg-indigo-900/20 rounded-lg p-4">
                        <h3 className="text-sm font-semibold text-indigo-900 dark:text-indigo-200 mb-2">
                          Key Takeaways
                        </h3>
                        <ul className="space-y-1">
                          {lesson.keyTakeaways.map((t, i) => (
                            <li
                              key={i}
                              className="text-sm text-indigo-800 dark:text-indigo-300"
                            >
                              &bull; {t}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}



                    {/* Undo bar after regeneration */}
                    {permissions?.canEdit && undoAvailable && (
                      <div className="mt-4 flex items-center justify-between rounded-lg bg-zinc-800 dark:bg-zinc-700 text-white px-4 py-3">
                        <span className="text-sm font-medium">
                          Lesson updated
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={handleUndo}
                          className="text-white hover:bg-zinc-600 dark:hover:bg-zinc-500"
                        >
                          Undo
                        </Button>
                      </div>
                    )}

                  </>
                )}

                {canMarkProgress && (
                  <div className="mt-8 pt-6 border-t border-zinc-200 dark:border-zinc-800 space-y-4">
                    <div role="status" aria-live="polite" className="sr-only">
                      {statusAnnouncement?.key === lessonKey
                        ? statusAnnouncement.message
                        : ""}
                    </div>

                    {progressLoading ? (
                      <div aria-busy="true" className="min-h-[44px] flex items-center">
                        <Skeleton className="h-[44px] w-full sm:w-36 rounded-lg" />
                      </div>
                    ) : isLessonDone ? (
                      <div className="space-y-4">
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50 dark:bg-emerald-950/30 px-4 py-3">
                          <div className="flex items-center gap-2 text-sm font-medium text-emerald-800 dark:text-emerald-200">
                            <CheckCircle2
                              className="w-5 h-5 text-emerald-500 shrink-0"
                              aria-hidden="true"
                            />
                            <span>Lesson done</span>
                          </div>
                          <Button
                            ref={undoButtonRef}
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => handleSetLessonDone(false)}
                            disabled={isSavingProgress}
                            className="min-h-[44px] sm:min-h-[36px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
                          >
                            {isSavingProgress ? "Saving..." : "Undo"}
                          </Button>
                        </div>

                        {progress?.isComplete ? (
                          <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-800/50 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                            <div>
                              <p className="text-sm font-semibold text-zinc-900 dark:text-white">
                                Course complete
                              </p>
                              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                                You have finished every lesson in this course.
                              </p>
                            </div>
                            <Link
                              href={`/courses/${id}/overview`}
                              className="inline-flex items-center justify-center min-h-[44px] rounded-lg px-4 py-2 text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-500 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-zinc-900"
                            >
                              Back to course overview
                            </Link>
                          </div>
                        ) : (
                          progress?.continueLesson &&
                          progress.continueLesson.lessonId !== lessonId && (
                            <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-800/50 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                              <div className="min-w-0 flex-1">
                                <p className="text-xs font-medium uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
                                  Next up
                                </p>
                                <p className="text-sm font-medium text-zinc-900 dark:text-white break-words">
                                  {progress.continueLesson.title}
                                </p>
                              </div>
                              <Link
                                href={lessonHref(id, progress.continueLesson)}
                                aria-label={`Next lesson: ${progress.continueLesson.title}`}
                                className="inline-flex items-center justify-center gap-2 min-h-[44px] rounded-lg px-4 py-2 text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-500 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-zinc-900"
                              >
                                <span>Next lesson</span>
                                <ArrowRight className="w-4 h-4 shrink-0" aria-hidden="true" />
                              </Link>
                            </div>
                          )
                        )}
                      </div>
                    ) : (
                      <div>
                        <Button
                          ref={markDoneButtonRef}
                          type="button"
                          onClick={() => handleSetLessonDone(true)}
                          disabled={isSavingProgress}
                          className="w-full sm:w-auto min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-zinc-900"
                        >
                          {isSavingProgress ? "Saving..." : "Mark as done"}
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                    <LearningResources
                      resources={lesson.learningResources}
                      sources={lesson.sources}
                      canRefresh={!!permissions?.canEdit}
                      creditsRemaining={creditsRemaining}
                      refreshing={refreshingResources}
                      error={resourceError}
                      onRefresh={handleRefreshResources}
                    />

                {showFeedback && permissions?.canEdit && <Dialog title="Improve this lesson" onClose={() => setShowFeedback(false)} busy={generating}>
                  <FeedbackSection dialogMode onSubmit={feedback => { setShowFeedback(false); handleGenerate(feedback); }} creditsRemaining={creditsRemaining} disabled={generating} generating={generating} />
                </Dialog>}
                {showVideoPicker && <Dialog title="Replace with YouTube video" onClose={() => setShowVideoPicker(false)} busy={swapping}>
                  <YouTubeVideoPicker defaultQuery={lesson.title} onSelect={handleSelectVideo} onCancel={() => { if (!swapping) setShowVideoPicker(false); }} />
                </Dialog>}
              </>
            )}
          </div>

          {/* Prev/next lesson navigation */}
          {!editing && (prevLesson || nextLesson) && (
            <div className="mt-4 flex justify-between gap-4">
              {prevLesson ? (
                <Link
                  href={`/courses/${id}/modules/${prevLesson.moduleId}/lessons/${prevLesson._id}`}
                  className="group max-w-[48%] rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-4 py-3 hover:border-indigo-300 dark:hover:border-indigo-700"
                >
                  <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                    &larr; Previous
                  </span>
                  <span className="block text-sm font-medium text-zinc-900 dark:text-white truncate group-hover:text-indigo-600 dark:group-hover:text-indigo-400">
                    {prevLesson.title}
                  </span>
                </Link>
              ) : (
                <span />
              )}
              {nextLesson && (
                <Link
                  href={`/courses/${id}/modules/${nextLesson.moduleId}/lessons/${nextLesson._id}`}
                  className="group max-w-[48%] rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-4 py-3 text-right hover:border-indigo-300 dark:hover:border-indigo-700"
                >
                  <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                    Next &rarr;
                  </span>
                  <span className="block text-sm font-medium text-zinc-900 dark:text-white truncate group-hover:text-indigo-600 dark:group-hover:text-indigo-400">
                    {nextLesson.title}
                  </span>
                </Link>
              )}
            </div>
          )}
        </div>

        {/* "On this page" TOC - wide screens only */}
        {!editing && !generating && lesson.content && tocItems.length > 1 && (
          <nav
            aria-label="On this page"
            className="hidden 2xl:block w-56 shrink-0"
          >
            <div className="sticky top-16">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400 mb-2">
                On this page
              </h3>
              <ul className="border-l border-zinc-200 dark:border-zinc-800">
                {tocItems.map((item) => (
                  <li key={item.id}>
                    <a
                      href={`#${item.id}`}
                      className={`block py-1 text-sm border-l-2 -ml-px ${
                        item.level === 3 ? "pl-6" : "pl-3"
                      } ${
                        activeHeading === item.id
                          ? "border-indigo-600 text-indigo-600 dark:text-indigo-400 font-medium"
                          : "border-transparent text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200"
                      }`}
                    >
                      {item.text}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          </nav>
        )}
      </div>
    </div>
  );
}
