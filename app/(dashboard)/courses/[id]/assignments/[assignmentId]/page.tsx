"use client";

import { useEffect, useState, use } from "react";
import Link from "next/link";
import { FileUploader, FileList, InstructionsViewer } from "@/components/project";
import { Skeleton, SkeletonText } from "@/components/ui/Skeleton";
import Button from "@/components/ui/Button";
import { useToast } from "@/lib/hooks/useToast";
import { isEmptyQuiz } from "@/lib/utils/quizAvailability";
import CourseAccessNotice, {
  type CourseAccessCheckPayload,
  type CourseAccessState,
  resolveAccessStateFromCourse,
} from "@/components/course/CourseAccessNotice";

type AssignmentType = "standard" | "quiz" | "project";

interface QuizQuestion {
  id: string;
  question: string;
  options: string[];
  correctAnswer: number;
  explanation?: string;
  points: number;
}

interface Assignment {
  _id: string;
  title: string;
  description: string;
  dueDate: string;
  points: number;
  submissionType: "text" | "file" | "url";
  isPublished: boolean;
  assignmentType?: AssignmentType;
  questions?: QuizQuestion[];
  quizSettings?: {
    timeLimit?: number;
    shuffleQuestions: boolean;
    showCorrectAnswers: boolean;
  };
  instructions?: string;
  projectSettings?: {
    maxFiles: number;
    allowedFileTypes?: string[];
  };
}

interface UploadedFile {
  id: string;
  filename: string;
  originalName: string;
  url: string;
  mimeType: string;
  size: number;
  uploadedAt: string;
}

interface Submission {
  _id: string;
  content?: string;
  fileUrl?: string;
  url?: string;
  status: string;
  grade?: number;
  feedback?: string;
  submittedAt?: string;
  bestScore?: number;
  quizAttempts?: Array<{ attemptNumber: number; completedAt?: string }>;
  files?: UploadedFile[];
}

interface Permissions {
  canEdit: boolean;
  canSubmit: boolean;
  canGrade: boolean;
}

export default function AssignmentDetailPage({
  params,
}: {
  params: Promise<{ id: string; assignmentId: string }>;
}) {
  const { id, assignmentId } = use(params);
  const toast = useToast();
  const [assignment, setAssignment] = useState<Assignment | null>(null);
  const [submission, setSubmission] = useState<Submission | null>(null);
  const [maxUploadBytes, setMaxUploadBytes] = useState(0);
  const [permissions, setPermissions] = useState<Permissions | null>(null);
  const [accessState, setAccessState] = useState<CourseAccessState | null>(null);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [formData, setFormData] = useState({
    content: "",
    url: "",
  });

  useEffect(() => {
    async function fetchData() {
      try {
        const res = await fetch(
          `/api/courses/${id}/assignments/${assignmentId}`
        );

        if (!res.ok) {
          if (res.status === 403 || res.status === 401) {
            const courseRes = await fetch(`/api/courses/${id}`).catch(() => null);
            const courseData: CourseAccessCheckPayload | null = courseRes?.ok
              ? await courseRes.json().catch(() => null)
              : null;
            setAccessState(resolveAccessStateFromCourse(courseRes, courseData));
          } else if (res.status === 404) {
            const courseRes = await fetch(`/api/courses/${id}`).catch(() => null);
            setAccessState(courseRes?.ok ? "not_found" : resolveAccessStateFromCourse(courseRes));
          } else {
            setAccessState("error");
          }
          return;
        }

        const data = await res.json();
        setAssignment(data.assignment);
        setSubmission(data.submission);
        setPermissions(data.permissions);
        setMaxUploadBytes(data.maxUploadBytes);

        if (data.submission) {
          setFormData({
            content: data.submission.content || "",
            url: data.submission.url || "",
          });
        }
      } catch {
        setAccessState("error");
      } finally {
        setLoading(false);
      }
    }
    fetchData();
  }, [id, assignmentId]);

  const handleSubmit = async (asDraft: boolean) => {
    setSubmitting(true);
    try {
      const payload: {
        content?: string;
        url?: string;
        status: "draft" | "submitted";
      } = {
        status: asDraft ? "draft" : "submitted",
      };
      // A project's work is its files. The API rejects an empty url, which
      // text answers omit and URL assignments must still send.
      if (assignment?.assignmentType !== "project") {
        payload.content = formData.content;
        if (formData.url || assignment?.submissionType !== "text") {
          payload.url = formData.url;
        }
      }

      const res = await fetch(
        `/api/courses/${id}/assignments/${assignmentId}/submissions`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
          body: JSON.stringify(payload),
        }
      );

      if (res.ok) {
        const data = await res.json();
        setSubmission(data.submission);
      }
    } catch { } finally {
      setSubmitting(false);
    }
  };

  const handlePublish = async () => {
    if (!assignment || publishing) return;
    setPublishing(true);
    const nextPublished = !assignment.isPublished;
    try {
      const res = await fetch(`/api/courses/${id}/assignments/${assignmentId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ isPublished: nextPublished }),
      });

      if (res.ok) {
        const data = await res.json();
        setAssignment(data.assignment);
        toast.success(nextPublished ? "Assignment published" : "Assignment unpublished");
      } else {
        const data = await res.json().catch(() => null);
        const message =
          (typeof data?.error === "string" && data.error.trim()) ||
          (nextPublished
            ? "Failed to publish assignment"
            : "Failed to unpublish assignment");
        toast.error(message);
      }
    } catch {
      toast.error(
        nextPublished
          ? "Failed to publish assignment"
          : "Failed to unpublish assignment"
      );
    } finally {
      setPublishing(false);
    }
  };

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto space-y-6">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-4 w-32" />
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-4">
          <SkeletonText lines={5} />
        </div>
        <Skeleton className="h-10 w-32" />
      </div>
    );
  }

  if (accessState) {
    return (
      <CourseAccessNotice
        courseId={id}
        state={accessState}
        resourceLabel="this assignment"
        notFoundTitle="Assignment not found"
        notFoundDescription="This assignment could not be found or is no longer available."
        backHref={`/courses/${id}/assignments`}
        backLabel="Back to assignments"
      />
    );
  }

  if (!assignment) return null;

  const isPastDue = new Date(assignment.dueDate) < new Date();
  const emptyQuiz = isEmptyQuiz({
    assignmentType: assignment.assignmentType || "standard",
    questions: assignment.questions,
  });
  const canTogglePublish = !emptyQuiz || assignment.isPublished;
  const canSubmitNow =
    permissions?.canSubmit &&
    assignment.isPublished &&
    submission?.status !== "graded";

  return (
    <div className="max-w-4xl mx-auto space-y-6 pb-20 lg:pb-8">
      <div className="mb-6">
        <Link
          href={`/courses/${id}/assignments`}
          className="text-sm text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
        >
          &larr; Back to assignments
        </Link>
      </div>

      {/* Assignment Details */}
      <div className="bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-6">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">
                {assignment.title}
              </h1>
              {assignment.assignmentType === "quiz" && (
                <span className="px-2 py-1 text-xs bg-violet-100 dark:bg-violet-900/50 text-violet-700 dark:text-violet-300 rounded">
                  Quiz
                </span>
              )}
              {assignment.assignmentType === "project" && (
                <span className="px-2 py-1 text-xs bg-green-100 dark:bg-green-900/50 text-green-700 dark:text-green-300 rounded">
                  Project
                </span>
              )}
              {permissions?.canEdit && emptyQuiz && (
                <span className="px-2 py-1 text-xs bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300 rounded">
                  No questions yet
                </span>
              )}
              {!assignment.isPublished && (
                <span className="px-2 py-1 text-xs bg-yellow-100 dark:bg-yellow-900/50 text-yellow-700 dark:text-yellow-300 rounded">
                  Draft
                </span>
              )}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-4 text-sm text-zinc-500 dark:text-zinc-400">
              <span>{assignment.points} points</span>
              <span>
                Due {new Date(assignment.dueDate).toLocaleString()}
                {isPastDue && (
                  <span className="ml-2 text-red-500">(Past due)</span>
                )}
              </span>
            </div>
          </div>

          {permissions?.canEdit && (
            <div className="flex flex-wrap gap-2 shrink-0">
              {canTogglePublish && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={publishing}
                  onClick={handlePublish}
                  className="min-h-[44px] sm:min-h-[36px]"
                >
                  {assignment.isPublished ? "Unpublish" : "Publish"}
                </Button>
              )}
              <Link
                href={`/courses/${id}/assignments/${assignmentId}/submissions`}
                className="inline-flex items-center justify-center min-h-[44px] sm:min-h-[36px] px-3 py-1.5 text-sm rounded-lg font-medium text-indigo-600 bg-indigo-50 dark:bg-indigo-900/20 hover:bg-indigo-100 dark:hover:bg-indigo-900/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
              >
                View Submissions
              </Link>
            </div>
          )}
        </div>

        {permissions?.canEdit && emptyQuiz && (
          <p className="mt-4 rounded-lg border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/30 px-4 py-3 text-sm text-amber-800 dark:text-amber-200">
            This quiz has no questions yet and stays hidden from learners.
          </p>
        )}

        <div className="mt-4 prose dark:prose-invert max-w-none">
          <p className="whitespace-pre-wrap">{assignment.description}</p>
        </div>
      </div>

      {/* Quiz Section */}
      {assignment.assignmentType === "quiz" && permissions?.canSubmit && (
        <div className="bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-6">
          <h2 className="text-lg font-semibold text-zinc-900 dark:text-white mb-4">
            Quiz
          </h2>

          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-4 text-sm">
              <div>
                <span className="text-zinc-500 dark:text-zinc-400">Questions:</span>{" "}
                <span className="font-medium text-zinc-900 dark:text-white">
                  {assignment.questions?.length || 0}
                </span>
              </div>
              <div>
                <span className="text-zinc-500 dark:text-zinc-400">Time limit:</span>{" "}
                <span className="font-medium text-zinc-900 dark:text-white">
                  {assignment.quizSettings?.timeLimit
                    ? `${assignment.quizSettings.timeLimit} minutes`
                    : "No limit"}
                </span>
              </div>
            </div>

            {submission?.grade !== undefined && (
              <div className="p-4 bg-green-50 dark:bg-green-900/20 rounded-lg">
                <p className="text-sm text-green-700 dark:text-green-300">
                  Your best score:{" "}
                  <span className="font-semibold">
                    {submission.grade}/{assignment.points}
                  </span>
                </p>
              </div>
            )}

            <Link
              href={`/courses/${id}/assignments/${assignmentId}/quiz`}
              className="inline-block px-4 py-2 text-sm font-medium text-white bg-violet-600 rounded-md hover:bg-violet-500"
            >
              {submission?.quizAttempts?.some((a) => !a.completedAt)
                ? "Resume Quiz"
                : submission?.grade !== undefined
                  ? "Retake Quiz"
                  : "Start Quiz"}
            </Link>
          </div>
        </div>
      )}

      {/* Project Section */}
      {assignment.assignmentType === "project" && permissions?.canSubmit && (
        <>
          {/* Instructions */}
          {assignment.instructions && (
            <div className="bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-6">
              <h2 className="text-lg font-semibold text-zinc-900 dark:text-white mb-4">
                Project Instructions
              </h2>
              <InstructionsViewer instructions={assignment.instructions} />
            </div>
          )}

          {/* File Upload */}
          <div className="bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-6">
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-white mb-4">
              Your Submission
            </h2>

            {submission?.status === "graded" ? (
              <div className="space-y-4">
                <div className="flex items-center gap-4">
                  <div className="text-2xl font-bold text-zinc-900 dark:text-white">
                    {submission.grade}/{assignment.points}
                  </div>
                  <span className="px-2 py-1 text-sm bg-green-100 dark:bg-green-900/50 text-green-700 dark:text-green-300 rounded">
                    Graded
                  </span>
                </div>

                {submission.feedback && (
                  <div>
                    <h3 className="text-sm font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                      Feedback
                    </h3>
                    <p className="text-zinc-600 dark:text-zinc-400 whitespace-pre-wrap">
                      {submission.feedback}
                    </p>
                  </div>
                )}

                <div>
                  <h3 className="text-sm font-medium text-zinc-700 dark:text-zinc-300 mb-2">
                    Submitted Files
                  </h3>
                  <FileList
                    files={submission.files || []}
                    courseId={id}
                    assignmentId={assignmentId}
                    canDelete={false}
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-6">
                {submission?.status === "submitted" && (
                  <div className="px-4 py-3 bg-indigo-50 dark:bg-indigo-900/20 rounded-md">
                    <p className="text-sm text-indigo-700 dark:text-indigo-300">
                      Submitted on{" "}
                      {submission.submittedAt
                        ? new Date(submission.submittedAt).toLocaleString()
                        : "N/A"}
                    </p>
                  </div>
                )}

                <div>
                  <h3 className="text-sm font-medium text-zinc-700 dark:text-zinc-300 mb-3">
                    Uploaded Files
                  </h3>
                  <FileList
                    files={submission?.files || []}
                    courseId={id}
                    assignmentId={assignmentId}
                    canDelete={submission?.status !== "submitted"}
                    onFileDeleted={() => {
                      // Refetch to update file list
                      fetch(`/api/courses/${id}/assignments/${assignmentId}`)
                        .then((res) => res.json())
                        .then((data) => setSubmission(data.submission));
                    }}
                  />
                </div>

                {submission?.status !== "submitted" && (
                  <FileUploader
                    courseId={id}
                    assignmentId={assignmentId}
                    maxFiles={assignment.projectSettings?.maxFiles || 5}
                    maxFileSize={maxUploadBytes}
                    allowedFileTypes={assignment.projectSettings?.allowedFileTypes}
                    currentFileCount={submission?.files?.length || 0}
                    onUploadingChange={setUploading}
                    onUploadComplete={async () => {
                      // Refetch to update file list
                      const res = await fetch(`/api/courses/${id}/assignments/${assignmentId}`);
                      if (!res.ok) throw new Error("Refresh failed");
                      setSubmission((await res.json()).submission);
                    }}
                  />
                )}

                {canSubmitNow && (submission?.files?.length || 0) > 0 && submission?.status !== "submitted" && (
                  <div className="flex gap-2 pt-4 border-t border-zinc-200 dark:border-zinc-700">
                    <Button
                      onClick={() => handleSubmit(false)}
                      disabled={submitting || uploading}
                    >
                      {submitting ? "Submitting..." : uploading ? "Uploading files..." : "Submit Project"}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {/* Standard Submission Section */}
      {(assignment.assignmentType === "standard" || !assignment.assignmentType) && permissions?.canSubmit && (
        <div className="bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-6">
          <h2 className="text-lg font-semibold text-zinc-900 dark:text-white mb-4">
            Your Submission
          </h2>

          {submission?.status === "graded" ? (
            <div className="space-y-4">
              <div className="flex items-center gap-4">
                <div className="text-2xl font-bold text-zinc-900 dark:text-white">
                  {submission.grade}/{assignment.points}
                </div>
                <span className="px-2 py-1 text-sm bg-green-100 dark:bg-green-900/50 text-green-700 dark:text-green-300 rounded">
                  Graded
                </span>
              </div>

              {submission.feedback && (
                <div>
                  <h3 className="text-sm font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                    Feedback
                  </h3>
                  <p className="text-zinc-600 dark:text-zinc-400 whitespace-pre-wrap">
                    {submission.feedback}
                  </p>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {submission?.status === "submitted" && (
                <div className="px-4 py-3 bg-indigo-50 dark:bg-indigo-900/20 rounded-md">
                  <p className="text-sm text-indigo-700 dark:text-indigo-300">
                    Submitted on{" "}
                    {submission.submittedAt
                      ? new Date(submission.submittedAt).toLocaleString()
                      : "N/A"}
                  </p>
                </div>
              )}

              {assignment.submissionType === "text" && (
                <div>
                  <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                    Your Answer
                  </label>
                  <textarea
                    rows={8}
                    value={formData.content}
                    onChange={(e) =>
                      setFormData({ ...formData, content: e.target.value })
                    }
                    disabled={submission?.status === "submitted"}
                    className="block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white disabled:opacity-50"
                    placeholder="Enter your answer..."
                  />
                </div>
              )}

              {assignment.submissionType === "file" && (
                <div>
                  <p className="text-sm text-zinc-500 dark:text-zinc-400">
                    File upload coming soon. Please submit a URL for now.
                  </p>
                </div>
              )}

              {assignment.submissionType !== "text" && (
                <div>
                  <label className="block text-sm font-medium text-zinc-700 dark:text-zinc-300 mb-1">
                    URL
                  </label>
                  <input
                    type="url"
                    value={formData.url}
                    onChange={(e) =>
                      setFormData({ ...formData, url: e.target.value })
                    }
                    disabled={submission?.status === "submitted"}
                    className="block w-full rounded-md border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white disabled:opacity-50"
                    placeholder="https://..."
                  />
                </div>
              )}

              {canSubmitNow && submission?.status !== "submitted" && (
                <div className="flex gap-2">
                  <Button
                    onClick={() => handleSubmit(false)}
                    disabled={submitting}
                  >
                    {submitting ? "Submitting..." : "Submit"}
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => handleSubmit(true)}
                    disabled={submitting}
                  >
                    Save Draft
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
