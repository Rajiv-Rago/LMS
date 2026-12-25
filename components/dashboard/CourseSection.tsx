"use client";

import React from "react";
import CourseCard from "@/components/dashboard/CourseCard";
import type { CourseProgressSummary } from "@/lib/hooks/useCourseProgress";

export interface LearningCourse {
  _id: string;
  title: string;
  description?: string;
  relation: "created" | "joined";
  instructor?: { name?: string } | null;
  moduleCount: number;
  lessonCount: number;
  syllabusStatus?: string;
  progress: CourseProgressSummary;
}

interface CourseSectionProps {
  title: string;
  courses: LearningCourse[];
  emptyMessage?: string;
  emptyState?: React.ReactNode;
  onDelete?: (courseId: string, courseTitle: string) => void;
}

export default function CourseSection({
  title,
  courses,
  emptyMessage = "No courses yet",
  emptyState,
  onDelete,
}: CourseSectionProps) {
  return (
    <div>
      <h2 className="text-lg font-semibold text-zinc-900 dark:text-white mb-4">
        {title}
      </h2>

      {courses.length === 0 ? (
        emptyState || (
          <p className="text-sm text-zinc-500 dark:text-zinc-400 py-4">
            {emptyMessage}
          </p>
        )
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {courses.map((course) => {
            const isCreated = course.relation === "created";
            const creatorName = course.instructor?.name?.trim() || "Deleted User";
            const lessonLabel =
              course.syllabusStatus === "generating" ||
              course.syllabusStatus === "pending"
                ? undefined
                : `${course.lessonCount} ${
                    course.lessonCount === 1 ? "lesson" : "lessons"
                  }`;

            return (
              <CourseCard
                key={course._id}
                courseId={course._id}
                title={course.title}
                description={course.description}
                creatorName={creatorName}
                badges={[
                  isCreated
                    ? { label: "Created", tone: "indigo" }
                    : { label: "Joined", tone: "zinc" },
                ]}
                metaLeft={`By ${creatorName}`}
                metaRight={lessonLabel}
                progress={course.progress}
                syllabusStatus={course.syllabusStatus}
                lessonCount={course.lessonCount}
                onDelete={
                  isCreated && onDelete
                    ? () => onDelete(course._id, course.title)
                    : undefined
                }
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
