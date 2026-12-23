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

/**
 * Compute the display grade for a submission scaled to assignment.points.
 *
 * - Newly graded quiz submissions store the scaled grade directly and set
 *   `gradeScaled: true`, so they are returned as-is without ever re-scaling.
 * - Instructor manual overrides set `gradedBy` and are always returned as-is.
 * - Legacy pre-scaling production quiz submissions lack `gradeScaled` and
 *   `gradedBy` and stored raw question points equal to `quizBestScore`; those
 *   are scaled on read without mutating the database.
 *
 * The test is on the submission's quiz attempts, not the assignment's current
 * type, so grades survive a quiz being converted to another type. Legacy grades
 * are scaled against the current questions; the original total was not stored.
 */
export function displayedGrade(
  submission: Pick<
    ISubmission,
    "grade" | "gradedBy" | "gradeScaled" | "bestScore" | "quizAttempts"
  >,
  assignment:
    | {
        points?: number;
        questions?: Array<Pick<IQuizQuestion, "points">>;
      }
    | null
    | undefined
): number | undefined {
  const { grade, gradedBy, gradeScaled } = submission;
  if (
    !assignment ||
    assignment.points === undefined ||
    gradedBy ||
    gradeScaled ||
    grade == null ||
    grade !== quizBestScore(submission)
  ) {
    return grade;
  }
  const total = quizQuestionPoints(assignment);
  return total ? assignmentScore(grade, total, assignment.points) : grade;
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
  attempt.answers = result.answers;
  attempt.score = result.score;
  attempt.completedAt = new Date();
  attempt.draft = undefined;
  attempt.draftRevision = undefined;
  submission.bestScore = getBestScore(submission.quizAttempts ?? []);
  if (!submission.gradedBy) {
    submission.grade = assignmentScore(
      submission.bestScore,
      result.totalPoints,
      assignment.points
    );
    submission.gradeScaled = true;
    submission.gradedAt = attempt.completedAt;
  }
  submission.status = "graded";
  submission.submittedAt = attempt.completedAt;
  return result;
}

export function expiredAttempt(
  submission: Pick<ISubmission, "quizAttempts">,
  assignment: Pick<IAssignment, "quizSettings">
): IQuizAttempt | undefined {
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
 * Strip draft answers/revisions and (when showCorrectAnswers is disabled or
 * unavailable) per-question quiz results from a submission for non-editors,
 * and scale legacy raw quiz grades on read.
 * Editors (canEdit === true) receive the full submission (with scaled grade).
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
  const grade = displayedGrade(submission, assignment);
  const gradeChanged = grade !== submission.grade;

  const toPlain = () =>
    typeof submission.toObject === "function"
      ? submission.toObject()
      : { ...submission };

  if (canEdit) {
    return gradeChanged ? { ...toPlain(), grade } : submission;
  }

  const hasQuizAttempts = Boolean(submission.quizAttempts?.length);
  const isQuiz = assignment?.assignmentType === "quiz";

  if (!isQuiz && !hasQuizAttempts) {
    return submission;
  }

  const canShowAnswers =
    isQuiz &&
    assignment.isPublished !== false &&
    Boolean(assignment.quizSettings?.showCorrectAnswers);

  if (canShowAnswers) {
    const hasDraftFields = Boolean(
      submission.quizAttempts?.some(
        (attempt) =>
          attempt.draft !== undefined || attempt.draftRevision !== undefined
      )
    );
    if (!hasDraftFields && !gradeChanged) {
      return submission;
    }
    const data = toPlain();
    const rawAttempts = data.quizAttempts as IQuizAttempt[] | undefined;
    return {
      ...data,
      ...(gradeChanged ? { grade } : {}),
      quizAttempts: rawAttempts?.map((attempt) => {
        const { draft: _draft, draftRevision: _rev, ...rest } = attempt;
        void _draft;
        void _rev;
        return rest;
      }),
    };
  }

  const data = toPlain();
  const rawAttempts = data.quizAttempts as IQuizAttempt[] | undefined;

  return {
    ...data,
    ...(gradeChanged ? { grade } : {}),
    quizAttempts: rawAttempts?.map((attempt) => ({
      attemptNumber: attempt.attemptNumber,
      score: attempt.score,
      startedAt: attempt.startedAt,
      ...(attempt.completedAt !== undefined
        ? { completedAt: attempt.completedAt }
        : {}),
    })),
  };
}
