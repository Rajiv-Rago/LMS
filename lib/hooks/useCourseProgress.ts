"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CourseProgress } from "@/lib/courseProgress";

export type { CourseProgress };

export type CourseProgressSummary = Omit<CourseProgress, "completedLessonIds"> & {
  completedLessonIds?: string[];
};

export interface LessonProgressPatchResponse {
  lessonId: string;
  done: boolean;
  completedAt: string | null;
  progress: CourseProgress;
}

export type LessonProgressPatchResult =
  | { ok: true; data: LessonProgressPatchResponse }
  | { ok: false; status: number; error: string };

export function lessonHref(
  courseId: string,
  lesson: { moduleId: string; lessonId: string }
): string {
  return `/courses/${courseId}/modules/${lesson.moduleId}/lessons/${lesson.lessonId}`;
}

export async function fetchCourseProgress(
  courseId: string,
  signal?: AbortSignal
): Promise<CourseProgress | null> {
  try {
    const res = await fetch(`/api/courses/${courseId}/progress`, {
      cache: "no-store",
      signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data.totalCount !== "number") return null;
    return data as CourseProgress;
  } catch {
    return null;
  }
}

export async function updateLessonProgress(
  courseId: string,
  moduleId: string,
  lessonId: string,
  body: { done?: boolean; visited?: true },
  signal?: AbortSignal
): Promise<LessonProgressPatchResult> {
  try {
    const res = await fetch(
      `/api/courses/${courseId}/modules/${moduleId}/lessons/${lessonId}/progress`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify(body),
        signal,
      }
    );
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const message =
        (typeof data?.error === "string" && data.error.trim()) ||
        "Could not update lesson progress. Please try again.";
      return { ok: false, status: res.status, error: message };
    }
    return { ok: true, data: data as LessonProgressPatchResponse };
  } catch {
    return {
      ok: false,
      status: 0,
      error: "Could not update lesson progress. Please try again.",
    };
  }
}

export function useCourseProgress(courseId: string, enabled = true) {
  const [state, setState] = useState<{
    courseId: string;
    progress: CourseProgress | null;
    loaded: boolean;
  }>({
    courseId,
    progress: null,
    loaded: false,
  });
  const writtenVersionByCourseRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    if (!enabled || !courseId) return;

    const controller = new AbortController();
    let active = true;
    const versionAtStart = writtenVersionByCourseRef.current.get(courseId) ?? 0;

    fetchCourseProgress(courseId, controller.signal).then((data) => {
      if (!active) return;
      const currentVersion = writtenVersionByCourseRef.current.get(courseId) ?? 0;
      if (currentVersion !== versionAtStart) return;
      setState({ courseId, progress: data, loaded: true });
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [courseId, enabled]);

  const isCurrent = state.courseId === courseId;
  const progress = enabled && isCurrent ? state.progress : null;
  const loading = enabled && (!isCurrent || !state.loaded);

  const setProgress = useCallback(
    (
      next:
        | CourseProgress
        | null
        | ((prev: CourseProgress | null) => CourseProgress | null)
    ) => {
      const currentVersion = writtenVersionByCourseRef.current.get(courseId) ?? 0;
      writtenVersionByCourseRef.current.set(courseId, currentVersion + 1);
      setState((prev) => {
        const currentProgress = prev.courseId === courseId ? prev.progress : null;
        return {
          courseId,
          progress: typeof next === "function" ? next(currentProgress) : next,
          loaded: true,
        };
      });
    },
    [courseId]
  );

  return { progress, setProgress, loading };
}
