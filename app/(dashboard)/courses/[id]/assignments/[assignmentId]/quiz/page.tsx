"use client";

import { useEffect, useRef, useState, useCallback, use } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { quizQueue } from "@/lib/utils/quizQueue";
import { QuestionCard, QuizTimer, QuizResults } from "@/components/quiz";
import { Skeleton } from "@/components/ui/Skeleton";
import { useQuizTutorVisibility } from "@/components/tutor/FloatingTutor";
import Button from "@/components/ui/Button";
import CourseAccessNotice, {
  type CourseAccessCheckPayload,
  type CourseAccessState,
  resolveAccessStateFromCourse,
} from "@/components/course/CourseAccessNotice";

interface Question {
  id: string;
  question: string;
  options: string[];
  points: number;
}

interface QuizAttempt {
  draftRevision?: number;
  attemptNumber: number;
  startedAt: string;
  remainingTime: number | null;
}

interface QuizInfo {
  title: string;
  description: string;
  points: number;
  dueDate: string;
  questionCount: number;
  timeLimit?: number;
  showCorrectAnswers: boolean;
}

interface AttemptSummary {
  attemptNumber: number;
  score: number;
  startedAt: string;
  completedAt?: string;
}

interface QuizResult {
  score: number;
  totalPoints: number;
  percentage: number;
  bestScore: number;
  attemptNumber: number;
  answers?: Array<{
    questionId: string;
    selectedAnswer: number;
    isCorrect: boolean;
    pointsEarned: number;
  }>;
  questions?: Array<{
    id: string;
    question: string;
    options: string[];
    correctAnswer: number;
    explanation?: string;
    points: number;
  }>;
}

export default function QuizPage({
  params,
}: {
  params: Promise<{ id: string; assignmentId: string }>;
}) {
  const { id, assignmentId } = use(params);
  const router = useRouter();

  // Quiz info (before starting)
  const [quizInfo, setQuizInfo] = useState<QuizInfo | null>(null);
  const [attempts, setAttempts] = useState<AttemptSummary[]>([]);
  const [bestScore, setBestScore] = useState<number | null>(null);

  // Active quiz state
  const [currentAttempt, setCurrentAttempt] = useState<QuizAttempt | null>(null);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [answers, setAnswers] = useState<Record<string, number>>({});

  // Results state
  const [result, setResult] = useState<QuizResult | null>(null);

  // UI state
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [hasActiveAttempt, setHasActiveAttempt] = useState(false);
  const [accessState, setAccessState] = useState<CourseAccessState | null>(null);
  const [error, setError] = useState<string | null>(null);

  useQuizTutorVisibility(loading || !!currentAttempt || hasActiveAttempt || !!accessState || (!!error && !quizInfo));

  // Fetch quiz info
  useEffect(() => {
    async function fetchQuizInfo() {
      try {
        const res = await fetch(
          `/api/courses/${id}/assignments/${assignmentId}/quiz`
        );
        if (!res.ok) {
          if (res.status === 403 || res.status === 401) {
            const courseRes = await fetch(`/api/courses/${id}`).catch(() => null);
            const courseData: CourseAccessCheckPayload | null = courseRes?.ok
              ? await courseRes.json().catch(() => null)
              : null;
            setAccessState(resolveAccessStateFromCourse(courseRes, courseData));
            return;
          }
          if (res.status === 404) {
            router.push(`/courses/${id}/assignments/${assignmentId}`);
            return;
          }
          throw new Error("Failed to fetch quiz");
        }

        const data = await res.json();

        // If instructor view, redirect to assignment page
        if (data.isInstructor) {
          router.push(`/courses/${id}/assignments/${assignmentId}`);
          return;
        }

        setHasActiveAttempt(!!data.hasActiveAttempt);
        setQuizInfo(data.quiz);
        setAttempts(data.attempts || []);
        setBestScore(data.bestScore);
      } catch {
        setError("Failed to load quiz");
      } finally {
        setLoading(false);
      }
    }
    fetchQuizInfo();
  }, [id, assignmentId, router]);

  const enqueue = useRef(quizQueue());
  const finishing = useRef(false);

  // Start or continue quiz
  const startQuiz = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      const res = await fetch(
        `/api/courses/${id}/assignments/${assignmentId}/quiz/start`,
        { method: "POST", headers: { "X-Requested-With": "XMLHttpRequest" } }
      );

      if (!res.ok) {
        const data = await res.json();
        throw new Error(data.error || "Failed to start quiz");
      }

      const data = await res.json();
      finishing.current = false;
      enqueue.current = quizQueue(data.attempt.draftRevision ?? 0);
      setHasActiveAttempt(true);
      setCurrentAttempt(data.attempt);
      setQuestions(data.questions);
      setAnswers(data.answers ?? {});
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start quiz");
    } finally {
      setLoading(false);
    }
  }, [id, assignmentId]);

  const sendAnswers = useCallback(
    (
      action: "save" | "submit",
      snapshot: Record<string, number>,
      expired = false
    ) => {
      if (!currentAttempt || finishing.current) return;
      if (action === "submit") {
        finishing.current = true;
        setSubmitting(true);
      }
      void enqueue.current(
        expired ? "expire" : action,
        async (current, revision, resync) => {
          try {
            const post = (draftRevision: number) =>
              fetch(
                `/api/courses/${id}/assignments/${assignmentId}/quiz/${action}`,
                {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    "X-Requested-With": "XMLHttpRequest",
                  },
                  body: JSON.stringify({
                    draftRevision,
                    answers: snapshot,
                    attemptNumber: currentAttempt.attemptNumber,
                  }),
                  signal: AbortSignal.timeout(10000),
                }
              );

            let res = await post(revision);
            let data = await res.json();
            if (action === "save" && res.status === 409) {
              const retry = resync(data.draftRevision);
              if (retry !== undefined) {
                res = await post(retry);
                data = await res.json();
              }
            }
            if (!res.ok) throw new Error(data.error || "Request failed");
            if (!current()) return;
            setError(null);
            if (action === "submit") {
              setResult(data);
              setCurrentAttempt(null);
              setHasActiveAttempt(false);
            }
          } catch {
            if (!current()) return;
            setError(
              action === "save"
                ? "Answers not saved. Check your connection."
                : "Could not submit. Please retry."
            );
          } finally {
            if (action === "submit") {
              finishing.current = false;
              setSubmitting(false);
            }
          }
        }
      );
    },
    [id, assignmentId, currentAttempt]
  );

  // Submit quiz
  const submitQuiz = useCallback(
    () => sendAnswers("submit", answers),
    [sendAnswers, answers]
  );

  // Handle time up
  const handleTimeUp = useCallback(() => {
    sendAnswers("submit", answers, true);
  }, [sendAnswers, answers]);

  // Handle retake
  const handleRetake = () => {
    setResult(null);
    startQuiz();
  };

  if (loading) {
    return (
      <div className="max-w-3xl mx-auto space-y-6">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-4 w-24" />
        <div className="space-y-6">
          {Array.from({ length: 3 }).map((_, i) => (
            <div
              key={i}
              className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-4 space-y-3"
            >
              <Skeleton className="h-5 w-full" />
              {Array.from({ length: 4 }).map((_, j) => (
                <Skeleton key={j} className="h-10 w-full" />
              ))}
            </div>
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
        resourceLabel="this quiz"
      />
    );
  }

  // Error state
  if (error && !currentAttempt && !result) {
    return (
      <div className="max-w-2xl mx-auto">
        <div className="bg-red-50 dark:bg-red-900/20 text-red-700 dark:text-red-300 rounded-lg p-4">
          <p>{error}</p>
          <Link
            href={`/courses/${id}/assignments/${assignmentId}`}
            className="mt-4 inline-block text-sm underline"
          >
            Back to assignment
          </Link>
        </div>
      </div>
    );
  }

  // Show results
  if (result) {
    return (
      <div className="max-w-3xl mx-auto">
        <QuizResults
          score={result.score}
          totalPoints={result.totalPoints}
          percentage={result.percentage}
          bestScore={result.bestScore}
          attemptNumber={result.attemptNumber}
          answers={result.answers}
          questions={result.questions}
          showCorrectAnswers={!!result.questions}
          courseId={id}
          assignmentId={assignmentId}
          onRetake={handleRetake}
        />
      </div>
    );
  }

  // Active quiz
  if (currentAttempt && questions.length > 0) {
    const answeredCount = Object.keys(answers).length;

    return (
      <div className="max-w-3xl mx-auto pb-24">
        {/* Timer */}
        {currentAttempt.remainingTime !== null && (
          <QuizTimer
            key={currentAttempt.attemptNumber}
            initialSeconds={currentAttempt.remainingTime}
            onTimeUp={handleTimeUp}
          />
        )}

        {error && (
          <p
            role="alert"
            className="mb-4 rounded-lg bg-red-50 dark:bg-red-900/20 px-4 py-3 text-sm text-red-700 dark:text-red-300"
          >
            {error}
          </p>
        )}

        {/* Progress */}
        <div className="mb-6">
          <div className="flex items-center justify-between mb-2">
            <span className="text-sm text-zinc-500 dark:text-zinc-400">
              Progress: {answeredCount}/{questions.length} answered
            </span>
            <span className="text-sm text-zinc-500 dark:text-zinc-400">
              Attempt #{currentAttempt.attemptNumber}
            </span>
          </div>
          <div className="h-2 bg-zinc-200 dark:bg-zinc-700 rounded-full overflow-hidden">
            <div
              className="h-full bg-indigo-600 transition-all duration-300"
              style={{
                width: `${(answeredCount / questions.length) * 100}%`,
              }}
            />
          </div>
        </div>

        {/* Questions */}
        <div className="space-y-6">
          {questions.map((question, index) => (
            <QuestionCard
              key={question.id}
              questionNumber={index + 1}
              question={question.question}
              options={question.options}
              points={question.points}
              selectedAnswer={answers[question.id] ?? null}
              onAnswerSelect={(answerIndex) => {
                // A pick made during submission would never be saved
                if (finishing.current) return;
                const next = { ...answers, [question.id]: answerIndex };
                setAnswers(next);
                sendAnswers("save", next);
              }}
            />
          ))}
        </div>

        {/* Submit button */}
        <div className="fixed bottom-0 left-0 right-0 bg-white dark:bg-zinc-900 border-t border-zinc-200 dark:border-zinc-800 p-4">
          <div className="max-w-3xl mx-auto flex items-center justify-between">
            <span className="text-sm text-zinc-500 dark:text-zinc-400">
              {answeredCount === questions.length
                ? "All questions answered"
                : `${questions.length - answeredCount} questions remaining`}
            </span>
            <Button onClick={submitQuiz} disabled={submitting}>
              {submitting ? "Submitting..." : "Submit Quiz"}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  // Quiz info / start screen
  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <div className="mb-6">
        <Link
          href={`/courses/${id}/assignments/${assignmentId}`}
          className="text-sm text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200"
        >
          &larr; Back to assignment
        </Link>
      </div>

      {quizInfo && (
        <>
          {/* Quiz Info Card */}
          <div className="bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-6">
            <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">
              {quizInfo.title}
            </h1>
            <p className="mt-2 text-zinc-600 dark:text-zinc-400">
              {quizInfo.description}
            </p>

            <div className="mt-6 grid grid-cols-2 gap-4">
              <div>
                <p className="text-sm text-zinc-500 dark:text-zinc-400">
                  Questions
                </p>
                <p className="text-lg font-semibold text-zinc-900 dark:text-white">
                  {quizInfo.questionCount}
                </p>
              </div>
              <div>
                <p className="text-sm text-zinc-500 dark:text-zinc-400">
                  Total Points
                </p>
                <p className="text-lg font-semibold text-zinc-900 dark:text-white">
                  {quizInfo.points}
                </p>
              </div>
              <div>
                <p className="text-sm text-zinc-500 dark:text-zinc-400">
                  Time Limit
                </p>
                <p className="text-lg font-semibold text-zinc-900 dark:text-white">
                  {quizInfo.timeLimit
                    ? `${quizInfo.timeLimit} minutes`
                    : "No limit"}
                </p>
              </div>
              <div>
                <p className="text-sm text-zinc-500 dark:text-zinc-400">
                  Due Date
                </p>
                <p className="text-lg font-semibold text-zinc-900 dark:text-white">
                  {new Date(quizInfo.dueDate).toLocaleDateString()}
                </p>
              </div>
            </div>

            {bestScore !== null && (
              <div className="mt-6 p-4 bg-green-50 dark:bg-green-900/20 rounded-lg">
                <p className="text-sm text-green-700 dark:text-green-300">
                  Your best score:{" "}
                  <span className="font-semibold">
                    {bestScore}/{quizInfo.points}
                  </span>
                </p>
              </div>
            )}

            <Button onClick={startQuiz} className="mt-6 w-full">
              {hasActiveAttempt ||
              attempts.some((attempt) => !attempt.completedAt)
                ? "Resume Quiz"
                : attempts.length === 0
                  ? "Start Quiz"
                  : "Start New Attempt"}
            </Button>
          </div>

          {/* Previous Attempts */}
          {attempts.length > 0 && (
            <div className="bg-white dark:bg-zinc-900 rounded-lg border border-zinc-200 dark:border-zinc-800 p-6">
              <h2 className="text-lg font-semibold text-zinc-900 dark:text-white mb-4">
                Previous Attempts
              </h2>
              <div className="space-y-3">
                {attempts.map((attempt) => (
                  <div
                    key={attempt.attemptNumber}
                    className="flex items-center justify-between py-2 border-b border-zinc-100 dark:border-zinc-800 last:border-0"
                  >
                    <div>
                      <p className="font-medium text-zinc-900 dark:text-white">
                        Attempt #{attempt.attemptNumber}
                      </p>
                      <p className="text-sm text-zinc-500 dark:text-zinc-400">
                        {attempt.completedAt
                          ? new Date(attempt.completedAt).toLocaleString()
                          : "In progress"}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="font-semibold text-zinc-900 dark:text-white">
                        {attempt.score}/{quizInfo.points}
                      </p>
                      <p className="text-sm text-zinc-500 dark:text-zinc-400">
                        {quizInfo.points > 0
                          ? Math.round((attempt.score / quizInfo.points) * 100)
                          : 0}
                        %
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Quiz Guidelines */}
          <div className="bg-zinc-50 dark:bg-zinc-800 rounded-lg p-4">
            <h3 className="font-medium text-zinc-900 dark:text-white mb-2">
              Guidelines
            </h3>
            <ul className="text-sm text-zinc-600 dark:text-zinc-400 space-y-1">
              <li>You can retake this quiz unlimited times.</li>
              <li>Your best score will be recorded in the gradebook.</li>
              {quizInfo.timeLimit && (
                <li>
                  You have {quizInfo.timeLimit} minutes to complete the quiz.
                </li>
              )}
              {quizInfo.showCorrectAnswers && (
                <li>Correct answers will be shown after submission.</li>
              )}
            </ul>
          </div>
        </>
      )}
    </div>
  );
}
