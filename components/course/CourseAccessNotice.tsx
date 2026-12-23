"use client";

import Link from "next/link";

export type CourseAccessState =
  | "enroll"
  | "restricted"
  | "unavailable"
  | "not_found"
  | "error";

export interface CourseAccessCheckPayload {
  permissions?: { canEnroll?: boolean };
}

export function resolveAccessStateFromCourse(
  courseRes: Response | null,
  courseData?: CourseAccessCheckPayload | null
): CourseAccessState {
  // The course API answers 404 when the viewer may not see the course at all
  // (restricted or removed by a moderator), so don't offer enrolment then.
  if (!courseRes?.ok) {
    return courseRes?.status === 404 ? "restricted" : "error";
  }
  if (courseData?.permissions?.canEnroll) {
    return "enroll";
  }
  return "unavailable";
}

interface CourseAccessNoticeProps {
  courseId: string;
  state: CourseAccessState;
  resourceLabel: string;
  notFoundTitle?: string;
  notFoundDescription?: string;
  backHref?: string;
  backLabel?: string;
}

export default function CourseAccessNotice({
  courseId,
  state,
  resourceLabel,
  notFoundTitle = "Not found",
  notFoundDescription = "This item could not be found or is no longer available.",
  backHref,
  backLabel,
}: CourseAccessNoticeProps) {
  if (state === "enroll") {
    return (
      <div className="max-w-2xl mx-auto py-12">
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 text-center space-y-4">
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-white">
            Enrollment required
          </h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Enroll in this course to view {resourceLabel}.
          </p>
          <div>
            <Link
              href={`/courses/${courseId}/overview`}
              className="inline-block rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
            >
              Go to course page to enroll
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (state === "restricted") {
    return (
      <div className="max-w-2xl mx-auto py-12">
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 text-center space-y-4">
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-white">
            Course not found
          </h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            This course may be private or no longer available.
          </p>
          <div>
            <Link
              href="/explore"
              className="inline-block rounded-lg border border-indigo-200 dark:border-indigo-800 px-4 py-2 text-sm font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950"
            >
              Back to Explore
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (state === "unavailable") {
    return (
      <div className="max-w-2xl mx-auto py-12">
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 text-center space-y-4">
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-white">
            Access restricted
          </h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            You do not have access to {resourceLabel} for this course.
          </p>
          <div>
            <Link
              href={`/courses/${courseId}/overview`}
              className="inline-block rounded-lg border border-zinc-300 dark:border-zinc-700 px-4 py-2 text-sm font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              Back to course
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (state === "not_found") {
    return (
      <div className="max-w-2xl mx-auto py-12">
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 text-center space-y-4">
          <h1 className="text-xl font-semibold text-zinc-900 dark:text-white">
            {notFoundTitle}
          </h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            {notFoundDescription}
          </p>
          <div>
            <Link
              href={backHref || `/courses/${courseId}/overview`}
              className="inline-block rounded-lg border border-zinc-300 dark:border-zinc-700 px-4 py-2 text-sm font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              {backLabel || "Back to course"}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-2xl mx-auto py-12">
      <div className="rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-900/20 p-6 text-center space-y-4">
        <h1 className="text-xl font-semibold text-zinc-900 dark:text-white">
          Unable to load {resourceLabel}
        </h1>
        <p className="text-sm text-red-700 dark:text-red-300">
          Something went wrong. Please try again later.
        </p>
        <div>
          <Link
            href={backHref || `/courses/${courseId}/overview`}
            className="inline-block rounded-lg border border-zinc-300 dark:border-zinc-700 px-4 py-2 text-sm font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            {backLabel || "Back to course"}
          </Link>
        </div>
      </div>
    </div>
  );
}
