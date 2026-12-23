"use client";

import { useEffect, useState, useCallback, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { BookOpen } from "lucide-react";
import GenerationInput from "@/components/dashboard/GenerationInput";
import CourseConfigModal, { CourseConfig } from "@/components/dashboard/CourseConfigModal";
import { ASSESSMENT_DRAFT_KEY, assessmentDraftSchema } from "@/lib/ai/intake/browserDraft";
import type { LearnerProfile } from "@/lib/ai/intake/profile";
import DiagnosticRunner from "@/components/dashboard/DiagnosticRunner";
import GeneratingCard from "@/components/dashboard/GeneratingCard";
import CourseSection from "@/components/dashboard/CourseSection";
import EmptyState from "@/components/ui/EmptyState";
import { useJobEvents } from "@/lib/hooks/useJobEvents";
import type { JobResult } from "@/lib/hooks/useJobPoller";
import { fetchAllPages } from "@/lib/utils/fetchAllPages";
import IncompleteListNotice from "@/components/ui/IncompleteListNotice";
import { Skeleton, SkeletonCard } from "@/components/ui/Skeleton";
import { useConfirm } from "@/lib/hooks/useConfirm";
import { useToast } from "@/lib/hooks/useToast";

interface CourseModule {
  lessons: unknown[];
}

interface Course {
  _id: string;
  title: string;
  description?: string;
  modules?: CourseModule[];
  instructor?: { name: string };
}

type GenerationPhase = "idle" | "submitting" | "generating" | "complete";

// useSearchParams requires a Suspense boundary at build time
export default function DashboardPage() {
  return (
    <Suspense>
      <DashboardContent />
    </Suspense>
  );
}

function DashboardContent() {
  const router = useRouter();
  const verified = useSearchParams().get("verified");
  const confirm = useConfirm();
  const toast = useToast();
  const [incomplete, setIncomplete] = useState(false);
  const [myCourses, setMyCourses] = useState<Course[]>([]);
  const [loading, setLoading] = useState(true);
  const [generationPhase, setGenerationPhase] = useState<GenerationPhase>("idle");
  const [generatingTopic, setGeneratingTopic] = useState("");
  const [error, setError] = useState("");
  const [courseLimit, setCourseLimit] = useState(5);
  // Config modal + diagnostic flow: Generate opens the modal first, syllabus only starts after assessment.
  const [configOpen, setConfigOpen] = useState(false);
  const [pendingTopic, setPendingTopic] = useState("");
  const [courseConfig, setCourseConfig] = useState<CourseConfig | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);

  useEffect(() => {
    try {
      const draft = assessmentDraftSchema.safeParse(JSON.parse(localStorage.getItem(ASSESSMENT_DRAFT_KEY) || "null"));
      if (draft.success) {
        setCourseConfig(draft.data.config);
        setGeneratingTopic(draft.data.config.topic);
      }
    } catch { /* Storage may be disabled or contain an older draft. */ }
  }, []);

  const handleComplete = useCallback(
    (result: JobResult) => {
      setActiveJobId(null);
      setGenerationPhase("complete");
      const courseId = (result.result as { courseId?: string })?.courseId;
      if (courseId) {
        router.refresh();
        router.push(`/courses/${courseId}/overview`);
      }
    },
    [router]
  );

  const handleFailed = useCallback((result: JobResult) => {
    setActiveJobId(null);
    setError(result.error || "Generation failed");
    setGenerationPhase("idle");
    setGeneratingTopic("");
    setCourseConfig(null);
  }, []);

  const { addJobs, removeJobs } = useJobEvents({
    onComplete: handleComplete,
    onFailed: handleFailed,
  });

  useEffect(() => {
    async function fetchData() {
      try {
        const [mine, meRes] = await Promise.all([
          fetchAllPages<Course>(
            "/api/courses/ai/my-courses",
            "courses",
            (course) => course._id
          ),
          fetch("/api/auth/me"),
        ]);

        setMyCourses(mine.items);
        setIncomplete(!mine.complete);

        if (meRes.ok) {
          const data = await meRes.json();
          const tier = data.user?.role === "admin" ? "admin" : (data.user?.subscriptionTier || "free");
          if (tier !== "free") setCourseLimit(Infinity);
        }
      } catch {
        // Handled by error boundary
      } finally {
        setLoading(false);
      }
    }
    fetchData();
  }, []);

  async function handleDelete(courseId: string, courseTitle: string) {
    const confirmed = await confirm({
      title: "Delete Course",
      message: `Are you sure you want to delete "${courseTitle}"? This action cannot be undone.`,
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!confirmed) return;

    try {
      const res = await fetch(`/api/courses/${courseId}`, {
        method: "DELETE",
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      if (res.ok) {
        setMyCourses((prev) => prev.filter((c) => c._id !== courseId));
        toast.success("Course deleted");
      } else {
        const data = await res.json();
        toast.error(data.error || "Failed to delete course");
      }
    } catch {
      toast.error("Failed to delete course");
    }
  }

  async function handleGenerate(topic: string) {
    // Open the config popup instead of generating immediately.
    setError("");
    setPendingTopic(topic);
    setConfigOpen(true);
  }

  function handleConfigContinue(config: CourseConfig) {
    setConfigOpen(false);
    setCourseConfig(config);
    setGeneratingTopic(config.topic);
    try {
      localStorage.setItem(ASSESSMENT_DRAFT_KEY, JSON.stringify({ version: 1, expiresAt: Date.now() + 7 * 24 * 3600000, config }));
    } catch { /* Planning remains usable without browser storage. */ }
  }

  async function handleDiagnosticComplete(learnerProfile: LearnerProfile) {
    if (!courseConfig) return;
    const { topic, complexity, passingScore, additionalContext } = courseConfig;
    setError("");
    setGenerationPhase("submitting");
    setGeneratingTopic(topic);

    try {
      const res = await fetch("/api/courses/generate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest",
        },
        body: JSON.stringify({
          topic,
          complexity,
          passingScore,
          additionalContext: additionalContext || undefined,
          learnerProfile,
          ...courseConfig.aiSelection,
        }),
      });

      if (res.status === 429) {
        const data = await res.json();
        setError(data.error || "Rate limit reached. Please try again later.");
        setGenerationPhase("idle");
        setGeneratingTopic("");
        setCourseConfig(null);
        return;
      }

      if (res.status === 503) {
        setError("AI service is temporarily unavailable. Please try again later.");
        setGenerationPhase("idle");
        setGeneratingTopic("");
        setCourseConfig(null);
        return;
      }

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "Failed to start generation");
      }

      const data = await res.json();
      try {
        localStorage.removeItem(ASSESSMENT_DRAFT_KEY);
        localStorage.removeItem(`kantigo-assessment:${topic}`);
      } catch { /* Storage may be disabled. */ }
      setGenerationPhase("generating");
      setActiveJobId(data.jobId);
      addJobs([{ jobId: data.jobId, meta: { topic } }]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start generation");
      setGenerationPhase("idle");
      setGeneratingTopic("");
      setCourseConfig(null);
    }
  }

  const limitReached = isFinite(courseLimit) && myCourses.length >= courseLimit;
  const isEmpty = myCourses.length === 0;

  if (loading) {
    return (
      <div className="space-y-6">
        <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-4">
          <Skeleton className="h-6 w-48 mb-4" />
          <Skeleton className="h-10 w-full" />
        </div>
        <div>
          <Skeleton className="h-5 w-32 mb-4" />
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 3 }).map((_, i) => (
              <SkeletonCard key={i} />
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {verified === "success" && (
        <div className="rounded-lg bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800 p-4">
          <p className="text-sm text-emerald-700 dark:text-emerald-300">
            Your email has been verified. All features are unlocked.
          </p>
        </div>
      )}
      {(verified === "expired" || verified === "invalid") && (
        <div className="rounded-lg bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 p-4">
          <p className="text-sm text-amber-700 dark:text-amber-300">
            {verified === "expired"
              ? "That verification link has expired."
              : "That verification link is invalid or was already used."}{" "}
            If your email still needs verifying, use the resend button in the
            banner above.
          </p>
        </div>
      )}

      <GenerationInput
        onSubmit={handleGenerate}
        disabled={generationPhase !== "idle"}
        limitReached={limitReached}
        showWelcome={isEmpty}
      />

      {error && (
        <div className="rounded-lg bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 p-4">
          <p className="text-sm text-red-700 dark:text-red-300">{error}</p>
        </div>
      )}

      {configOpen && (
        <CourseConfigModal
          initialTopic={pendingTopic}
          onClose={() => setConfigOpen(false)}
          onContinue={handleConfigContinue}
        />
      )}

      {courseConfig && generationPhase === "idle" && (
        <DiagnosticRunner
          config={courseConfig}
          onBack={() => {
            try { localStorage.removeItem(ASSESSMENT_DRAFT_KEY); } catch { /* Storage may be disabled. */ }
            setCourseConfig(null);
          }}
          onComplete={handleDiagnosticComplete}
        />
      )}

      {(generationPhase === "generating" || generationPhase === "submitting") && generatingTopic && (
        <GeneratingCard
          topic={generatingTopic}
          onCancel={() => {
            if (activeJobId) removeJobs([activeJobId]);
            setActiveJobId(null);
            setGenerationPhase("idle");
            setGeneratingTopic("");
            setCourseConfig(null);
          }}
        />
      )}

      {incomplete && <IncompleteListNotice />}

      <CourseSection
        title="My Courses"
        courses={myCourses}
        onDelete={handleDelete}
        emptyState={
          <EmptyState
            icon={BookOpen}
            title="No courses yet"
            description="Generate your first course to get started"
            action={{
              label: "Generate Course",
              onClick: () => {
                window.scrollTo({ top: 0, behavior: "smooth" });
                const input = document.querySelector<HTMLInputElement>(
                  'input[placeholder="What do you want to learn?"]'
                );
                input?.focus();
              },
            }}
          />
        }
      />

    </div>
  );
}
