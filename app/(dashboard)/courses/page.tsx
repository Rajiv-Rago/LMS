"use client";

import { useCallback, useEffect, useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { BookOpen, RotateCcw, Trash2 } from "lucide-react";
import { fetchAllPages } from "@/lib/utils/fetchAllPages";
import IncompleteListNotice from "@/components/ui/IncompleteListNotice";
import { Skeleton, SkeletonCard } from "@/components/ui/Skeleton";
import EmptyState from "@/components/ui/EmptyState";
import { useConfirm } from "@/lib/hooks/useConfirm";
import { useToast } from "@/lib/hooks/useToast";

interface User {
  id: string;
  name: string;
  email: string;
  role: "user" | "admin";
}

interface Course {
  _id: string;
  title: string;
  description: string;
  instructor: { _id: string; name: string } | null;
  enrolledCount?: number;
  isEnrolled?: boolean;
  isPublished: boolean;
  owner?: string;
}

interface TrashedCourse {
  _id: string;
  title: string;
  description?: string;
  deletedAt: string;
  purgeAt?: string;
}

type Filter = "all" | "created" | "enrolled";
type TrashStatus = "loading" | "loaded" | "error";

export default function CoursesPage() {
  const router = useRouter();
  const confirm = useConfirm();
  const toast = useToast();
  const [user, setUser] = useState<User | null>(null);
  const [courses, setCourses] = useState<Course[]>([]);
  const [trash, setTrash] = useState<TrashedCourse[]>([]);
  const [trashStatus, setTrashStatus] = useState<TrashStatus>("loading");
  const [trashError, setTrashError] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [autoPurgeEnabled, setAutoPurgeEnabled] = useState<boolean | null>(null);
  const [retentionDays, setRetentionDays] = useState<number | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [incomplete, setIncomplete] = useState(false);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [menuOpen, setMenuOpen] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const fetchCourses = useCallback(async () => {
    const { response, items, complete } = await fetchAllPages<Course>(
      "/api/courses",
      "courses",
      (course) => course._id
    );
    if (response.ok) setCourses(items);
    setIncomplete(!complete);
  }, []);

  const fetchTrash = useCallback(async () => {
    setTrashStatus("loading");
    setTrashError(null);
    setRestoreError(null);
    try {
      const res = await fetch("/api/courses/trash");
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setTrashStatus("error");
        setTrashError(data?.error || "Unable to load trash.");
        return;
      }

      const data = await res.json();
      setTrash(Array.isArray(data.courses) ? data.courses : []);
      setAutoPurgeEnabled(
        typeof data.autoPurgeEnabled === "boolean" ? data.autoPurgeEnabled : null
      );
      setRetentionDays(
        typeof data.retentionDays === "number" ? data.retentionDays : null
      );
      setTrashStatus("loaded");
    } catch {
      setTrashStatus("error");
      setTrashError("Unable to load trash.");
    }
  }, []);

  useEffect(() => {
    async function fetchData() {
      try {
        const [userResult] = await Promise.allSettled([
          fetch("/api/auth/me"),
          fetchCourses().catch(() => setIncomplete(true)),
        ]);

        if (userResult.status === "fulfilled" && userResult.value.ok) {
          const userData = await userResult.value.json();
          setUser(userData.user);
        }
      } catch {
        // Handled by error boundary
      } finally {
        setLoading(false);
      }
    }
    void fetchData();
  }, [fetchCourses]);

  useEffect(() => {
    if (!user) return;
    void fetchTrash();
  }, [user, fetchTrash]);

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(null);
      }
    }
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, []);

  const isOwner = (course: Course) =>
    user && (course.instructor?._id === user.id || course.owner === user.id);

  const filteredCourses = courses
    .filter((course) => {
      if (filter === "created") return isOwner(course);
      if (filter === "enrolled") return course.isEnrolled;
      return true;
    })
    .filter(
      (course) =>
        course.title.toLowerCase().includes(search.toLowerCase()) ||
        course.description.toLowerCase().includes(search.toLowerCase())
    );

  const handleDelete = async (courseId: string, courseTitle: string) => {
    setMenuOpen(null);
    const message =
      autoPurgeEnabled === true && retentionDays !== null
        ? `Move "${courseTitle}" to Trash? You can restore it from Trash for ${retentionDays} ${retentionDays === 1 ? "day" : "days"} before it is permanently deleted.`
        : autoPurgeEnabled === false
          ? `Move "${courseTitle}" to Trash? You can restore it later from the Trash section.`
          : `Move "${courseTitle}" to Trash? You can restore it from the Trash section while it remains in Trash.`;
    const confirmed = await confirm({
      title: "Move Course to Trash",
      message,
      confirmLabel: "Move to Trash",
      destructive: true,
    });
    if (!confirmed) return;

    try {
      const res = await fetch(`/api/courses/${courseId}`, {
        method: "DELETE",
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        setCourses((prev) => prev.filter((c) => c._id !== courseId));
        if (data && typeof data.autoPurgeEnabled === "boolean") {
          setAutoPurgeEnabled(data.autoPurgeEnabled);
        }
        await fetchTrash();
        toast.success("Course moved to trash");
      } else {
        const data = await res.json().catch(() => null);
        toast.error(data?.error || "Failed to delete course");
      }
    } catch {
      toast.error("Failed to delete course");
    }
  };

  const handleRestore = async (courseId: string) => {
    setRestoringId(courseId);
    setRestoreError(null);
    try {
      const res = await fetch(
        `/api/courses/trash?id=${encodeURIComponent(courseId)}`,
        {
          method: "PATCH",
          headers: { "X-Requested-With": "XMLHttpRequest" },
        }
      );
      if (res.ok) {
        setTrash((prev) => prev.filter((c) => c._id !== courseId));
        await fetchCourses().catch(() => setIncomplete(true));
        toast.success("Course restored");
      } else {
        const data = await res.json().catch(() => null);
        const message = data?.error || "Unable to restore course";
        setRestoreError(message);
        toast.error(message);
        if (res.status === 404) {
          await fetchTrash();
        }
      }
    } catch {
      const message = "Unable to restore course";
      setRestoreError(message);
      toast.error(message);
    } finally {
      setRestoringId(null);
    }
  };

  const filters: { key: Filter; label: string }[] = [
    { key: "all", label: "All" },
    { key: "created", label: "Created" },
    { key: "enrolled", label: "Enrolled" },
  ];

  if (loading) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-8 w-40" />
        <Skeleton className="h-10 w-full rounded-lg" />
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <SkeletonCard key={i} />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">
            Courses
          </h1>
          <p className="mt-1 text-sm text-zinc-500 dark:text-zinc-400">
            Browse and manage your courses
          </p>
        </div>
      </div>

      <div className="flex flex-col sm:flex-row gap-3">
        <input
          type="text"
          placeholder="Search courses..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full sm:max-w-md rounded-lg border border-zinc-300 dark:border-zinc-700 px-3 py-2 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white placeholder-zinc-400 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
        />
        <div className="flex rounded-lg border border-zinc-300 dark:border-zinc-700 overflow-hidden">
          {filters.map((f) => (
            <button
              key={f.key}
              onClick={() => setFilter(f.key)}
              className={`px-3 py-2 text-sm font-medium transition-colors ${
                filter === f.key
                  ? "bg-indigo-600 text-white"
                  : "bg-white dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-700"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>
      </div>

      {incomplete && <IncompleteListNotice />}

      {filteredCourses.length === 0 ? (
        search || filter !== "all" ? (
          <div className="bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-8 text-center">
            <p className="text-sm text-zinc-500 dark:text-zinc-400">
              No courses found matching your criteria.
            </p>
          </div>
        ) : (
          <EmptyState
            icon={BookOpen}
            title="No courses"
            description="You haven't created or enrolled in any courses yet"
          />
        )
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {filteredCourses.map((course) => {
            const owned = isOwner(course);
            const isEnrolled = course.isEnrolled;

            return (
              <div
                key={course._id}
                onClick={() => router.push(`/courses/${course._id}/overview`)}
                className="relative cursor-pointer bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 hover:border-indigo-500 dark:hover:border-indigo-500 transition-colors overflow-hidden"
              >
                <div className="p-4">
                  <div className="flex items-start justify-between">
                    <h3 className="text-base font-semibold text-zinc-900 dark:text-white truncate flex-1">
                      {course.title}
                    </h3>
                    <div className="flex items-center gap-1 ml-2">
                      {!course.isPublished && owned && !course.owner && (
                        <span className="px-2 py-1 text-xs bg-yellow-100 dark:bg-yellow-900/50 text-yellow-700 dark:text-yellow-300 rounded">
                          Draft
                        </span>
                      )}
                      {owned && (
                        <div ref={menuOpen === course._id ? menuRef : null} className="relative">
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              setMenuOpen(menuOpen === course._id ? null : course._id);
                            }}
                            className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 transition-colors"
                            aria-label="Course actions"
                          >
                            <svg className="w-4 h-4" fill="currentColor" viewBox="0 0 20 20">
                              <path d="M10 6a2 2 0 110-4 2 2 0 010 4zM10 12a2 2 0 110-4 2 2 0 010 4zM10 18a2 2 0 110-4 2 2 0 010 4z" />
                            </svg>
                          </button>
                          {menuOpen === course._id && (
                            <div className="absolute right-0 top-full mt-1 w-36 bg-white dark:bg-zinc-900 rounded-md border border-zinc-200 dark:border-zinc-800 shadow-lg z-50 py-1">
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleDelete(course._id, course.title);
                                }}
                                className="w-full text-left px-3 py-2 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors"
                              >
                                Delete
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                  <p className="mt-2 text-sm text-zinc-500 dark:text-zinc-400 line-clamp-2">
                    {course.description}
                  </p>
                  <div className="mt-4 flex items-center justify-between text-xs text-zinc-500 dark:text-zinc-400">
                    <span>By {course.instructor?.name ?? "Deleted user"}</span>
                    <span>{course.enrolledCount ?? 0} students</span>
                  </div>
                  {isEnrolled && !owned && (
                    <div className="mt-3">
                      <span className="px-2 py-1 text-xs bg-green-100 dark:bg-green-900/50 text-green-700 dark:text-green-300 rounded">
                        Enrolled
                      </span>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {user && (
        <div className="bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800">
          <button
            type="button"
            onClick={() => {
              const next = !trashOpen;
              setTrashOpen(next);
              if (next) void fetchTrash();
            }}
            aria-expanded={trashOpen}
            className="w-full flex items-center justify-between px-4 py-3 text-left text-sm font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800/50 rounded-lg transition-colors"
          >
            <span className="flex items-center gap-2">
              <Trash2 className="w-4 h-4 text-zinc-500" />
              Trash{trashStatus === "loaded" && trash.length > 0 ? ` (${trash.length})` : ""}
            </span>
            <span className="text-xs text-zinc-500 dark:text-zinc-400">
              {trashOpen ? "Hide" : "Show"}
            </span>
          </button>

          {trashOpen && (
            <div className="border-t border-zinc-200 dark:border-zinc-800 px-4 py-3 space-y-3">
              {restoreError && (
                <p
                  role="alert"
                  className="text-sm text-red-600 dark:text-red-400"
                >
                  {restoreError}
                </p>
              )}

              {trashStatus === "loading" && trash.length === 0 ? (
                <p className="text-sm text-zinc-500 dark:text-zinc-400">
                  Loading trash...
                </p>
              ) : trashStatus === "error" ? (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p
                    role="alert"
                    className="text-sm text-red-600 dark:text-red-400"
                  >
                    {trashError || "Unable to load trash."}
                  </p>
                  <button
                    type="button"
                    onClick={() => void fetchTrash()}
                    className="px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 transition-colors"
                  >
                    Retry
                  </button>
                </div>
              ) : trash.length === 0 ? (
                <p className="text-sm text-zinc-500 dark:text-zinc-400">
                  Trash is empty.
                </p>
              ) : (
                trash.map((course) => (
                  <div
                    key={course._id}
                    className="flex flex-wrap items-center justify-between gap-3 py-2 border-b last:border-b-0 border-zinc-100 dark:border-zinc-800"
                  >
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-zinc-900 dark:text-white truncate">
                        {course.title}
                      </p>
                      <p className="text-xs text-zinc-500 dark:text-zinc-400">
                        Deleted {new Date(course.deletedAt).toLocaleDateString()}
                        {autoPurgeEnabled === true && course.purgeAt
                          ? ` · Deletes permanently after ${new Date(course.purgeAt).toLocaleString()}`
                          : ""}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={restoringId === course._id}
                      onClick={() => handleRestore(course._id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-indigo-200 dark:border-indigo-800 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 disabled:opacity-50 transition-colors"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      {restoringId === course._id ? "Restoring..." : "Restore"}
                    </button>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
