"use client";

import { useEffect, useState, use } from "react";
import Link from "next/link";
import { useToast } from "@/lib/hooks/useToast";
import { fetchAllPages } from "@/lib/utils/fetchAllPages";
import IncompleteListNotice from "@/components/ui/IncompleteListNotice";
import { Skeleton, SkeletonCard } from "@/components/ui/Skeleton";
import Button from "@/components/ui/Button";
import EmptyState from "@/components/ui/EmptyState";
import CourseAccessNotice, {
  type CourseAccessCheckPayload,
  type CourseAccessState,
  resolveAccessStateFromCourse,
} from "@/components/course/CourseAccessNotice";
import { ClipboardList } from "lucide-react";
import { isEmptyQuiz } from "@/lib/utils/quizAvailability";

type AssignmentType = "standard" | "quiz" | "project";

interface Assignment {
  _id: string;
  title: string;
  description: string;
  dueDate: string;
  points: number;
  isPublished: boolean;
  assignmentType?: AssignmentType;
  questions?: unknown[];
  module?: { title: string };
}

interface User {
  id: string;
  role: "user" | "admin";
}

interface CourseData {
  instructor: string | { _id: string };
  owner?: string;
}

export default function AssignmentsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const toast = useToast();
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [user, setUser] = useState<User | null>(null);
  const [course, setCourse] = useState<CourseData | null>(null);
  const [accessState, setAccessState] = useState<CourseAccessState | null>(null);
  const [incomplete, setIncomplete] = useState(false);
  const [loading, setLoading] = useState(true);
  const [showNew, setShowNew] = useState(false);
  const [filter, setFilter] = useState<"all" | AssignmentType>("all");
  const [formData, setFormData] = useState({
    title: "",
    description: "",
    dueDate: "",
    points: 100,
    submissionType: "text" as "text" | "file" | "url",
    assignmentType: "standard" as AssignmentType,
  });

  useEffect(() => {
    async function fetchData() {
      try {
        const [userRes, allAssignments, courseRes] = await Promise.all([
          fetch("/api/auth/me"),
          fetchAllPages<Assignment>(
            `/api/courses/${id}/assignments`,
            "assignments",
            (a) => a._id
          ),
          fetch(`/api/courses/${id}`),
        ]);

        if (userRes.ok) {
          const userData = await userRes.json();
          setUser(userData.user);
        }

        let courseData: (CourseAccessCheckPayload & { course?: CourseData }) | null = null;
        if (courseRes.ok) {
          courseData = await courseRes.json();
          if (courseData?.course) setCourse(courseData.course);
        }

        const assignmentsRes = allAssignments.response;
        if (!assignmentsRes.ok) {
          if (assignmentsRes.status === 403 || assignmentsRes.status === 401) {
            setAccessState(resolveAccessStateFromCourse(courseRes, courseData));
          } else if (assignmentsRes.status === 404) {
            setAccessState("restricted");
          } else {
            setAccessState("error");
          }
          return;
        }

        setAssignments(allAssignments.items);
        setIncomplete(!allAssignments.complete);
      } catch {
        setAccessState("error");
      } finally {
        setLoading(false);
      }
    }
    fetchData();
  }, [id]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await fetch(`/api/courses/${id}/assignments`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({
          ...formData,
          dueDate: new Date(formData.dueDate).toISOString(),
        }),
      });

      if (res.ok) {
        const data = await res.json();
        setAssignments([...assignments, data.assignment]);
        setShowNew(false);
        setFormData({
          title: "",
          description: "",
          dueDate: "",
          points: 100,
          submissionType: "text",
          assignmentType: "standard",
        });
        toast.success("Assignment created");
      } else {
        const data = await res.json();
        toast.error(data.error || "Failed to create assignment");
      }
    } catch {
      toast.error("Failed to create assignment");
    }
  };

  const instructorId =
    course?.instructor && typeof course.instructor === "object"
      ? course.instructor._id
      : course?.instructor;
  const isInstructorOrOwner =
    user?.role === "admin" ||
    (user && instructorId === user.id) ||
    (user && course?.owner === user.id);

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto space-y-6">
        <Skeleton className="h-8 w-48" />
        <div className="space-y-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <SkeletonCard key={i} />
          ))}
        </div>
      </div>
    );
  }

  if (accessState) {
    return (
      <CourseAccessNotice
        courseId={id}
        state={accessState}
        resourceLabel="assignments"
      />
    );
  }

  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <div className="mb-6">
        <Link
          href={`/courses/${id}/overview`}
          className="text-sm text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
        >
          &larr; Back to course
        </Link>
      </div>

      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">
          Assignments
        </h1>
        {isInstructorOrOwner && (
          <Button onClick={() => setShowNew(true)}>
            New Assignment
          </Button>
        )}
      </div>

      {incomplete && <IncompleteListNotice />}

      {/* Filter Tabs */}
      <div className="flex gap-1 p-1 bg-zinc-100 dark:bg-zinc-800 rounded-lg w-fit">
        {[
          { value: "all", label: "All" },
          { value: "standard", label: "Standard" },
          { value: "quiz", label: "Quizzes" },
          { value: "project", label: "Projects" },
        ].map((tab) => (
          <button
            key={tab.value}
            onClick={() => setFilter(tab.value as typeof filter)}
            className={`px-3 py-1.5 text-sm font-medium rounded-md transition-colors ${
              filter === tab.value
                ? "bg-white dark:bg-zinc-700 text-zinc-900 dark:text-white shadow-sm"
                : "text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {showNew && (
        <form
          onSubmit={handleCreate}
          className="bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-6 space-y-4"
        >
          <h2 className="text-lg font-semibold text-zinc-900 dark:text-white">
            Create Assignment
          </h2>

          <div>
            <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300">
              Title
            </label>
            <input
              type="text"
              required
              value={formData.title}
              onChange={(e) =>
                setFormData({ ...formData, title: e.target.value })
              }
              className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white"
            />
          </div>

          <div>
            <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300">
              Description
            </label>
            <textarea
              rows={3}
              required
              value={formData.description}
              onChange={(e) =>
                setFormData({ ...formData, description: e.target.value })
              }
              className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white"
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300">
                Due Date
              </label>
              <input
                type="datetime-local"
                required
                value={formData.dueDate}
                onChange={(e) =>
                  setFormData({ ...formData, dueDate: e.target.value })
                }
                className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300">
                Points
              </label>
              <input
                type="number"
                required
                min={0}
                max={1000}
                value={formData.points}
                onChange={(e) =>
                  setFormData({ ...formData, points: parseInt(e.target.value) })
                }
                className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300">
                Assignment Type
              </label>
              <select
                value={formData.assignmentType}
                onChange={(e) =>
                  setFormData({
                    ...formData,
                    assignmentType: e.target.value as AssignmentType,
                  })
                }
                className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white"
              >
                <option value="standard">Standard Assignment</option>
                <option value="quiz">Quiz</option>
                <option value="project">Project</option>
              </select>
            </div>

            {formData.assignmentType === "standard" && (
              <div>
                <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300">
                  Submission Type
                </label>
                <select
                  value={formData.submissionType}
                  onChange={(e) =>
                    setFormData({
                      ...formData,
                      submissionType: e.target.value as "text" | "file" | "url",
                    })
                  }
                  className="mt-1 block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white"
                >
                  <option value="text">Text</option>
                  <option value="file">File Upload</option>
                  <option value="url">URL</option>
                </select>
              </div>
            )}
          </div>

          {formData.assignmentType === "quiz" && (
            <div className="p-3 bg-violet-50 dark:bg-violet-900/20 rounded-lg">
              <p className="text-sm text-violet-700 dark:text-violet-300">
                New quizzes stay as drafts and remain hidden from learners until they have questions.
              </p>
            </div>
          )}

          {formData.assignmentType === "project" && (
            <div className="p-3 bg-green-50 dark:bg-green-900/20 rounded-lg">
              <p className="text-sm text-green-700 dark:text-green-300">
                After creating, edit the assignment to add project instructions and file settings.
              </p>
            </div>
          )}

          <div className="flex gap-2">
            <Button type="submit">
              Create
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={() => setShowNew(false)}
            >
              Cancel
            </Button>
          </div>
        </form>
      )}

      {(() => {
        const filteredAssignments = assignments.filter((a) => {
          if (filter === "all") return true;
          return (a.assignmentType || "standard") === filter;
        });

        if (filteredAssignments.length === 0) {
          return (
            <EmptyState
              icon={ClipboardList}
              title="No assignments"
              description={
                filter === "all"
                  ? "This course has no assignments yet"
                  : `No ${filter === "standard" ? "standard assignments" : filter + "s"} yet`
              }
            />
          );
        }

        return (
          <div className="space-y-4">
            {filteredAssignments.map((assignment) => {
              const isPastDue = new Date(assignment.dueDate) < new Date();
              const assignmentType = assignment.assignmentType || "standard";
              const showNoQuestionsLabel =
                Boolean(isInstructorOrOwner) &&
                isEmptyQuiz({ assignmentType, questions: assignment.questions });

              return (
                <Link
                  key={assignment._id}
                  href={`/courses/${id}/assignments/${assignment._id}`}
                  className="block bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-4 hover:border-indigo-500 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
                >
                  <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-base font-semibold text-zinc-900 dark:text-white">
                          {assignment.title}
                        </h3>
                        {assignmentType === "quiz" && (
                          <span className="px-2 py-0.5 text-xs bg-violet-100 dark:bg-violet-900/50 text-violet-700 dark:text-violet-300 rounded">
                            Quiz
                          </span>
                        )}
                        {assignmentType === "project" && (
                          <span className="px-2 py-0.5 text-xs bg-green-100 dark:bg-green-900/50 text-green-700 dark:text-green-300 rounded">
                            Project
                          </span>
                        )}
                        {showNoQuestionsLabel && (
                          <span className="px-2 py-0.5 text-xs bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300 rounded">
                            No questions yet
                          </span>
                        )}
                        {!assignment.isPublished && (
                          <span className="px-2 py-0.5 text-xs bg-yellow-100 dark:bg-yellow-900/50 text-yellow-700 dark:text-yellow-300 rounded">
                            Draft
                          </span>
                        )}
                        {isPastDue && assignment.isPublished && (
                          <span className="px-2 py-0.5 text-xs bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300 rounded">
                            Past Due
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400 line-clamp-2">
                        {assignment.description}
                      </p>
                    </div>
                    <div className="sm:text-right shrink-0">
                      <p className="font-medium text-zinc-900 dark:text-white">
                        {assignment.points} pts
                      </p>
                      <p className="text-sm text-zinc-500 dark:text-zinc-400">
                        Due {new Date(assignment.dueDate).toLocaleDateString()}
                      </p>
                    </div>
                  </div>
                </Link>
              );
            })}
          </div>
        );
      })()}
    </div>
  );
}
