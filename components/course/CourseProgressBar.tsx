"use client";

import { CheckCircle2 } from "lucide-react";

interface CourseProgressBarProps {
  completedCount: number;
  totalCount: number;
  percent: number;
  isComplete?: boolean;
  compact?: boolean;
  label?: string;
  className?: string;
}

export function formatLessonsDone(completedCount: number, totalCount: number): string {
  return `${completedCount} of ${totalCount} ${totalCount === 1 ? "lesson" : "lessons"} done`;
}

export function LessonDoneMark({ className = "" }: { className?: string }) {
  return (
    <span className={`inline-flex items-center shrink-0 ${className}`}>
      <CheckCircle2
        className="w-4 h-4 text-emerald-500"
        aria-hidden="true"
      />
      <span className="sr-only">Done</span>
    </span>
  );
}

export default function CourseProgressBar({
  completedCount,
  totalCount,
  percent,
  isComplete,
  compact = false,
  label = "Course progress",
  className = "",
}: CourseProgressBarProps) {
  if (totalCount <= 0) return null;

  const clampedPercent = Math.max(0, Math.min(100, percent));
  const complete = Boolean(isComplete || (totalCount > 0 && completedCount >= totalCount));
  const summary = formatLessonsDone(completedCount, totalCount);

  return (
    <div className={`space-y-1.5 ${className}`}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span
          className={
            compact
              ? "text-zinc-600 dark:text-zinc-400"
              : "font-medium text-zinc-700 dark:text-zinc-300"
          }
        >
          {summary}
        </span>
        <span
          className={
            complete
              ? "font-medium text-emerald-600 dark:text-emerald-400"
              : "text-zinc-500 dark:text-zinc-400"
          }
        >
          {clampedPercent}%
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={clampedPercent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={summary}
        className={`${compact ? "h-1.5" : "h-2"} w-full overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800`}
      >
        <div
          className={`h-full rounded-full transition-all ${
            complete ? "bg-emerald-500" : "bg-indigo-600 dark:bg-indigo-500"
          }`}
          style={{ width: `${clampedPercent}%` }}
        />
      </div>
    </div>
  );
}
