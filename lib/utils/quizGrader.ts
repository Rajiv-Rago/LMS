import type {
  IAssignment,
  ISubmission,
  IQuizQuestion,
  IQuizAnswer,
  IQuizAttempt,
} from "@/lib/models";

interface GradeQuizResult {
  answers: IQuizAnswer[];
  score: number;
  totalPoints: number;
  percentage: number;
}

/**
 * Grade a quiz attempt by comparing student answers to correct answers
 * @param questions - The quiz questions with correct answers
 * @param studentAnswers - Map of questionId to selected answer index
 * @returns Graded answers with score breakdown
 */
export function gradeQuiz(
  questions: IQuizQuestion[],
  studentAnswers: Record<string, number>
): GradeQuizResult {
  const gradedAnswers: IQuizAnswer[] = [];
  let totalScore = 0;
  let totalPoints = 0;

  for (const question of questions) {
    const selectedAnswer = studentAnswers[question.id];
    const isCorrect = selectedAnswer === question.correctAnswer;
    const pointsEarned = isCorrect ? question.points : 0;

    gradedAnswers.push({
      questionId: question.id,
      selectedAnswer: selectedAnswer ?? -1,
      isCorrect,
      pointsEarned,
    });

    totalScore += pointsEarned;
    totalPoints += question.points;
  }

  return {
    answers: gradedAnswers,
    score: totalScore,
    totalPoints,
    percentage: totalPoints > 0 ? Math.round((totalScore / totalPoints) * 100) : 0,
  };
}

/**
 * Calculate the best score from multiple quiz attempts
 * @param attempts - Array of quiz attempts
 * @returns The highest score achieved
 */
export function getBestScore(attempts: IQuizAttempt[]): number {
  if (attempts.length === 0) return 0;
  return Math.max(...attempts.map((a) => a.score));
}

/**
 * Check if an attempt is still within the time limit
 * @param startedAt - When the attempt started
 * @param timeLimitMinutes - Time limit in minutes (optional)
 * @returns Whether the attempt is still valid
 */
export function isAttemptValid(
  startedAt: Date,
  timeLimitMinutes?: number
): boolean {
  if (!timeLimitMinutes) return true;

  const now = new Date();
  const startTime = new Date(startedAt);
  const elapsedMinutes = (now.getTime() - startTime.getTime()) / (1000 * 60);

  return elapsedMinutes <= timeLimitMinutes;
}

/**
 * Get remaining time for an attempt in seconds
 * @param startedAt - When the attempt started
 * @param timeLimitMinutes - Time limit in minutes
 * @returns Remaining time in seconds, or null if no time limit
 */
export function getRemainingTime(
  startedAt: Date,
  timeLimitMinutes?: number
): number | null {
  if (!timeLimitMinutes) return null;

  const now = new Date();
  const startTime = new Date(startedAt);
  const elapsedSeconds = (now.getTime() - startTime.getTime()) / 1000;
  const totalSeconds = timeLimitMinutes * 60;

  return Math.max(0, Math.ceil(totalSeconds - elapsedSeconds));
}

/**
 * Shuffle an array using Fisher-Yates algorithm
 * Used for shuffling questions when quizSettings.shuffleQuestions is true
 */
export function shuffleArray<T>(array: T[]): T[] {
  const shuffled = [...array];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

export function quizQuestionPoints(
  assignment: { questions?: Array<Pick<IQuizQuestion, "points">> } | null | undefined
): number {
  return assignment?.questions?.reduce((sum, question) => sum + question.points, 0) ?? 0;
}

export function assignmentScore(raw: number, total: number, points: number): number {
  if (total <= 0) return 0;
  // Capped: questions removed after an attempt can leave raw above the total
  return Math.min(points, Math.round((raw / total) * points * 100) / 100);
}

export function savedAnswers(attempt: Pick<IQuizAttempt, "draft">): Record<string, number> {
  return Object.fromEntries(
    (attempt.draft ?? []).map((a) => [a.questionId, a.selectedAnswer])
  );
}

export function quizBestScore(
  submission: Pick<ISubmission, "bestScore" | "quizAttempts">
): number | undefined {
  if (submission.bestScore != null) return submission.bestScore;
  const completed = submission.quizAttempts?.filter((attempt) => attempt.completedAt);
  return completed?.length ? getBestScore(completed) : undefined;
}

type ScoringAssignment = {
  points?: number;
  questions?: Array<Pick<IQuizQuestion, "points">>;
};

/**
 * A raw attempt score on the assignment's points, using the question total the
 * attempt was graded against. Attempts stored before totals were recorded fall
 * back to the current questions, and stay raw if there are none.
 */
export function attemptScore(
  attempt: Pick<IQuizAttempt, "score" | "totalPoints">,
  assignment: ScoringAssignment
): number {
  const total = attempt.totalPoints ?? quizQuestionPoints(assignment);
  if (assignment.points === undefined || (!total && attempt.totalPoints == null)) {
    return attempt.score;
  }
  return assignmentScore(attempt.score, total, assignment.points);
}

const completedAttempts = (submission: Pick<ISubmission, "quizAttempts">) =>
  submission.quizAttempts?.filter((attempt) => attempt.completedAt) ?? [];

/** The best attempt on the assignment's points, compared by each one's own fraction */
export function bestScaledScore(
  submission: Pick<ISubmission, "bestScore" | "quizAttempts">,
  assignment: ScoringAssignment
): number | undefined {
  const completed = completedAttempts(submission);
  if (completed.length) {
    return Math.max(...completed.map((a) => attemptScore(a, assignment)));
  }
  return submission.bestScore == null
    ? undefined
    : attemptScore({ score: submission.bestScore }, assignment);
}

/**
 * The grade to show, out of the assignment's current points.
 *
 * - Instructor grades (`gradedBy`) are returned exactly as entered.
 * - Automatic grades (`gradeScaled`) follow the best attempt's fraction, so
 *   they keep their percentage if the assignment's points change and do not
 *   move when questions are edited.
 * - Grades stored before scaling lack both markers and equal the best raw
 *   score. They are scaled on read, without changing the database.
 *
 * The test is on the submission's quiz attempts, not the assignment's current
 * type, so grades survive a quiz being converted to another type.
 */
export function displayedGrade(
  submission: Pick<
    ISubmission,
    "grade" | "gradedBy" | "gradeScaled" | "bestScore" | "quizAttempts"
  >,
  assignment: ScoringAssignment | null | undefined
): number | undefined {
  const { grade, gradedBy, gradeScaled } = submission;
  if (!assignment || assignment.points === undefined || gradedBy || grade == null) {
    return grade;
  }
  if (gradeScaled) {
    const completed = completedAttempts(submission);
    // Without every total there is nothing reliable to recompute from
    if (!completed.length || completed.some((a) => a.totalPoints == null)) {
      return grade;
    }
  } else if (grade !== quizBestScore(submission)) {
    return grade;
  }
  return bestScaledScore(submission, assignment) ?? grade;
}

/** The answers that refer to a real option of a current question */
export function draftFrom(
  questions: IQuizQuestion[],
  answers: Record<string, number>
) {
  return questions.flatMap((q) => {
    const selectedAnswer = answers[q.id];
    return Number.isInteger(selectedAnswer) &&
      selectedAnswer >= 0 &&
      selectedAnswer < q.options.length
      ? [{ questionId: q.id, selectedAnswer }]
      : [];
  });
}

/**
 * Whether a request made at `revision` may replace the stored draft: it must be
 * the next one, or an exact repeat of the stored one. A request without a
 * revision is only safe while nothing has been saved.
 */
export function checkDraftRevision(
  attempt: Pick<IQuizAttempt, "draft" | "draftRevision">,
  revision: number | undefined,
  draft: Array<{ questionId: string; selectedAnswer: number }>
): "next" | "replay" | "conflict" {
  const stored = attempt.draftRevision ?? 0;
  if (revision === undefined) return stored === 0 ? "next" : "conflict";
  if (revision === stored + 1) return "next";
  const saved = savedAnswers(attempt);
  return revision === stored &&
    draft.length === Object.keys(saved).length &&
    draft.every((a) => saved[a.questionId] === a.selectedAnswer)
    ? "replay"
    : "conflict";
}

export function finishQuiz(
  submission: Pick<
    ISubmission,
    | "quizAttempts"
    | "grade"
    | "gradeScaled"
    | "status"
    | "gradedBy"
    | "bestScore"
    | "submittedAt"
    | "gradedAt"
  >,
  assignment: Pick<IAssignment, "questions" | "points">,
  attempt: IQuizAttempt,
  answers = savedAnswers(attempt)
): GradeQuizResult {
  const result = gradeQuiz(assignment.questions ?? [], answers);
  // Pin older attempts to the total they are being compared at now, so that
  // later question edits cannot move the grade
  if (result.totalPoints) {
    for (const earlier of completedAttempts(submission)) {
      earlier.totalPoints ??= result.totalPoints;
    }
  }
  attempt.answers = result.answers;
  attempt.score = result.score;
  attempt.totalPoints = result.totalPoints;
  attempt.completedAt = new Date();
  attempt.draft = undefined;
  attempt.draftRevision = undefined;
  const best = completedAttempts(submission).reduce((a, b) =>
    attemptScore(b, assignment) > attemptScore(a, assignment) ? b : a
  , attempt);
  submission.bestScore = best.score;
  if (!submission.gradedBy) {
    submission.grade = attemptScore(best, assignment);
    submission.gradeScaled = true;
    submission.gradedAt = attempt.completedAt;
  }
  submission.status = "graded";
  submission.submittedAt = attempt.completedAt;
  return result;
}

export function expiredAttempt(
  submission: Pick<ISubmission, "quizAttempts">,
  assignment: Pick<IAssignment, "quizSettings" | "questions">
): IQuizAttempt | undefined {
  // With no questions left there is nothing to grade against, and grading
  // would overwrite what is stored
  if (!assignment.questions?.length) return undefined;
  const attempt = submission.quizAttempts?.at(-1);
  if (
    !attempt ||
    attempt.completedAt ||
    isAttemptValid(attempt.startedAt, assignment.quizSettings?.timeLimit)
  ) {
    return undefined;
  }
  return attempt;
}

export async function finalizeExpiredQuiz<T extends ISubmission>(
  submission: T,
  assignment: Pick<IAssignment, "questions" | "points" | "quizSettings">,
  reload?: () => Promise<T | null>
): Promise<T> {
  let current: T = submission;
  for (let retries = 0; ; retries++) {
    const attempt = expiredAttempt(current, assignment);
    if (!attempt) return current;
    finishQuiz(current, assignment, attempt);
    try {
      await current.save();
      return current;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        error.name !== "VersionError" ||
        retries >= 5
      ) {
        throw error;
      }
      const model = current.constructor as {
        findById?: (id: unknown) => Promise<T | null>;
      };
      const fresh = reload
        ? await reload()
        : typeof model?.findById === "function"
          ? await model.findById(current._id)
          : null;
      if (!fresh) return current;
      current = fresh;
    }
  }
}

export interface StudentQuizQuestion {
  id: string;
  question: string;
  options: string[];
  points: number;
}

/**
 * Strip answer keys and explanations from quiz questions for non-editors.
 */
export function stripQuizQuestionAnswers(
  questions: IQuizQuestion[]
): StudentQuizQuestion[] {
  return questions.map((q) => ({
    id: q.id,
    question: q.question,
    options: q.options,
    points: q.points,
  }));
}

type QuizAssignmentSummary = Pick<
  IAssignment,
  "assignmentType" | "quizSettings"
> & {
  isPublished?: boolean;
  points?: number;
  questions?: Array<Pick<IQuizQuestion, "points">>;
};

/**
 * Prepare a submission for a response: quiz grades and scores are put on the
 * assignment's points and, for non-editors, draft answers are removed, as are
 * per-question results unless showCorrectAnswers is enabled.
 */
export function sanitizeSubmissionForViewer<
  T extends Pick<ISubmission, "quizAttempts"> &
    Partial<
      Pick<ISubmission, "grade" | "gradedBy" | "gradeScaled" | "bestScore">
    > & {
      toObject?: () => Record<string, unknown>;
    }
>(
  submission: T,
  assignment: QuizAssignmentSummary | null | undefined,
  canEdit: boolean
): T | Record<string, unknown> {
  const attempts = submission.quizAttempts ?? [];
  const isQuiz = assignment?.assignmentType === "quiz";
  const hideResults =
    !canEdit &&
    (isQuiz || attempts.length > 0) &&
    !(
      isQuiz &&
      assignment.isPublished !== false &&
      assignment.quizSettings?.showCorrectAnswers
    );
  const hideDrafts =
    !canEdit &&
    attempts.some(
      (a) => a.draft !== undefined || a.draftRevision !== undefined
    );

  const scale = (attempt: IQuizAttempt) =>
    assignment && attempt.completedAt
      ? attemptScore(attempt, assignment)
      : attempt.score;
  const grade = displayedGrade(submission, assignment);
  const bestScore =
    assignment && submission.bestScore != null
      ? bestScaledScore(submission, assignment)
      : submission.bestScore;

  if (
    !hideResults &&
    !hideDrafts &&
    grade === submission.grade &&
    bestScore === submission.bestScore &&
    attempts.every((a) => scale(a) === a.score)
  ) {
    return submission;
  }

  const data =
    typeof submission.toObject === "function"
      ? submission.toObject()
      : { ...submission };
  const rawAttempts = data.quizAttempts as IQuizAttempt[] | undefined;

  return {
    ...data,
    ...(grade !== submission.grade ? { grade } : {}),
    ...(bestScore !== submission.bestScore ? { bestScore } : {}),
    quizAttempts: rawAttempts?.map((attempt) => {
      if (hideResults) {
        return {
          attemptNumber: attempt.attemptNumber,
          score: scale(attempt),
          startedAt: attempt.startedAt,
          ...(attempt.completedAt !== undefined
            ? { completedAt: attempt.completedAt }
            : {}),
        };
      }
      const { draft, draftRevision, ...rest } = attempt;
      return {
        ...rest,
        ...(canEdit ? { draft, draftRevision } : {}),
        score: scale(attempt),
      };
    }),
  };
}
