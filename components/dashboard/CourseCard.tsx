"use client";

import React, { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import CourseProgressBar from "@/components/course/CourseProgressBar";
import {
  lessonHref,
  type CourseProgressSummary,
} from "@/lib/hooks/useCourseProgress";

export interface CourseCardBadge {
  label: string;
  tone: "indigo" | "zinc" | "amber" | "emerald";
}

export interface CourseCardProps {
  courseId: string;
  title: string;
  description?: string;
  creatorName: string;
  badges?: CourseCardBadge[];
  metaLeft?: string;
  metaRight?: string;
  progress?: CourseProgressSummary;
  syllabusStatus?: string;
  lessonCount?: number;
  onDelete?: () => void;
}

const badgeStyles: Record<CourseCardBadge["tone"], string> = {
  indigo:
    "bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300",
  zinc: "bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300",
  amber:
    "bg-yellow-100 dark:bg-yellow-900/50 text-yellow-700 dark:text-yellow-300",
  emerald:
    "bg-green-100 dark:bg-green-900/50 text-green-700 dark:text-green-300",
};

export default function CourseCard({
  courseId,
  title,
  description,
  creatorName,
  badges = [],
  metaLeft,
  metaRight,
  progress,
  syllabusStatus,
  lessonCount,
  onDelete,
}: CourseCardProps) {
  const titleId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        setMenuOpen(false);
        menuButtonRef.current?.focus();
      }
    }
    document.addEventListener("mousedown", handleClick);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  function handleMenuBlur(e: React.FocusEvent<HTMLDivElement>) {
    if (!menuOpen) return;
    const nextTarget = e.relatedTarget as Node | null;
    if (!menuRef.current?.contains(nextTarget)) {
      setMenuOpen(false);
    }
  }

  const overviewHref = `/courses/${courseId}/overview`;
  const isGenerating =
    syllabusStatus === "generating" || syllabusStatus === "pending";
  const hasPublishedLessons = Boolean(progress && progress.totalCount > 0);
  const showLearningFooter = progress !== undefined;

  return (
    <article
      className={`relative flex flex-col rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-5 hover:border-indigo-500 dark:hover:border-indigo-500 transition-colors focus-within:ring-2 focus-within:ring-indigo-500/30 ${
        menuOpen ? "z-30" : ""
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1.5">
          {badges.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {badges.map((badge) => (
                <span
                  key={badge.label}
                  className={`inline-flex items-center px-2 py-0.5 text-xs font-medium rounded ${badgeStyles[badge.tone]}`}
                >
                  {badge.label}
                </span>
              ))}
            </div>
          )}
          <h3
            id={titleId}
            className="text-base font-semibold text-zinc-900 dark:text-white"
          >
            <Link
              href={overviewHref}
              className="block truncate hover:text-indigo-600 dark:hover:text-indigo-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded after:absolute after:inset-0 after:z-0 after:content-['']"
            >
              {title}
            </Link>
          </h3>
        </div>

        {onDelete && (
          <div
            ref={menuRef}
            onBlur={handleMenuBlur}
            className="relative z-10 shrink-0 -mr-2 -mt-2"
          >
            <button
              ref={menuButtonRef}
              type="button"
              onClick={() => setMenuOpen((prev) => !prev)}
              aria-expanded={menuOpen}
              aria-label={`Course actions for ${title}`}
              className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-600 dark:hover:bg-zinc-800 dark:hover:text-zinc-300 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
            >
              <svg
                className="w-4 h-4"
                aria-hidden="true"
                fill="currentColor"
                viewBox="0 0 20 20"
              >
                <path d="M10 6a2 2 0 110-4 2 2 0 010 4zM10 12a2 2 0 110-4 2 2 0 010 4zM10 18a2 2 0 110-4 2 2 0 010 4z" />
              </svg>
            </button>
            {menuOpen && (
              <div className="absolute right-0 top-full mt-1 w-36 bg-white dark:bg-zinc-900 rounded-md border border-zinc-200 dark:border-zinc-800 shadow-lg z-50 py-1">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    onDelete();
                  }}
                  className="w-full min-h-[44px] sm:min-h-[36px] text-left px-3 py-2 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500"
                >
                  Delete
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {description && (
        <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400 line-clamp-2">
          {description}
        </p>
      )}

      {showLearningFooter && (
        <div className="mt-4">
          {isGenerating ? (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Generating lessons…
            </p>
          ) : hasPublishedLessons && progress ? (
            <CourseProgressBar
              completedCount={progress.completedCount}
              totalCount={progress.totalCount}
              percent={progress.percent}
              isComplete={progress.isComplete}
              compact
              label={`${title} progress`}
            />
          ) : (
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {lessonCount === 0
                ? "No lessons yet"
                : "No published lessons yet"}
            </p>
          )}
        </div>
      )}

      <div className="mt-4 flex items-center justify-between gap-2 text-xs text-zinc-500 dark:text-zinc-400">
        <span className="truncate">{metaLeft ?? `By ${creatorName}`}</span>
        {metaRight && <span className="shrink-0">{metaRight}</span>}
      </div>

      {showLearningFooter && (
        <div className="relative z-10 mt-auto pt-4 flex items-center justify-between gap-3">
          {progress?.continueLesson ? (
            <Link
              href={lessonHref(courseId, progress.continueLesson)}
              aria-describedby={titleId}
              className="inline-flex items-center justify-center w-full min-h-[44px] rounded-lg px-4 py-2 text-sm font-medium text-white bg-indigo-600 hover:bg-indigo-500 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-zinc-900"
            >
              Continue
            </Link>
          ) : progress?.isComplete ? (
            <div className="flex items-center justify-between gap-2 w-full">
              <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                Course complete
              </span>
              <Link
                href={overviewHref}
                aria-describedby={titleId}
                className="inline-flex items-center justify-center min-h-[44px] rounded-lg px-3 py-2 text-sm font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
              >
                Open course
              </Link>
            </div>
          ) : (
            <Link
              href={overviewHref}
              aria-describedby={titleId}
              className="inline-flex items-center justify-center w-full min-h-[44px] rounded-lg px-4 py-2 text-sm font-medium text-zinc-700 dark:text-zinc-200 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
            >
              Open course
            </Link>
          )}
        </div>
      )}
    </article>
  );
}
