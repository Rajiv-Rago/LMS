import {
  assignmentScore,
  displayedGrade,
  expiredAttempt,
  finalizeExpiredQuiz,
  finishQuiz,
  gradeQuiz,
  getBestScore,
  isAttemptValid,
  getRemainingTime,
  quizBestScore,
  savedAnswers,
  shuffleArray,
  stripQuizQuestionAnswers,
  sanitizeSubmissionForViewer,
} from "./quizGrader";
import type { IAssignment, IQuizQuestion, IQuizAttempt, ISubmission } from "@/lib/models";

function makeQuestion(overrides: Partial<IQuizQuestion> = {}): IQuizQuestion {
  return {
    id: overrides.id || "q1",
    question: overrides.question || "What is 1+1?",
    options: overrides.options || ["1", "2", "3"],
    correctAnswer: overrides.correctAnswer ?? 1,
    points: overrides.points ?? 10,
    explanation: overrides.explanation,
  };
}

describe("quizGrader", () => {
  describe("gradeQuiz", () => {
    it("grades all correct answers", () => {
      const questions = [
        makeQuestion({ id: "q1", correctAnswer: 0, points: 10 }),
        makeQuestion({ id: "q2", correctAnswer: 2, points: 20 }),
      ];
      const answers = { q1: 0, q2: 2 };

      const result = gradeQuiz(questions, answers);

      expect(result.score).toBe(30);
      expect(result.totalPoints).toBe(30);
      expect(result.percentage).toBe(100);
      expect(result.answers).toHaveLength(2);
      expect(result.answers[0].isCorrect).toBe(true);
      expect(result.answers[1].isCorrect).toBe(true);
    });

    it("grades all wrong answers", () => {
      const questions = [
        makeQuestion({ id: "q1", correctAnswer: 0, points: 10 }),
        makeQuestion({ id: "q2", correctAnswer: 2, points: 20 }),
      ];
      const answers = { q1: 1, q2: 0 };

      const result = gradeQuiz(questions, answers);

      expect(result.score).toBe(0);
      expect(result.totalPoints).toBe(30);
      expect(result.percentage).toBe(0);
      expect(result.answers[0].isCorrect).toBe(false);
      expect(result.answers[0].pointsEarned).toBe(0);
    });

    it("grades mixed correct and wrong answers", () => {
      const questions = [
        makeQuestion({ id: "q1", correctAnswer: 1, points: 10 }),
        makeQuestion({ id: "q2", correctAnswer: 0, points: 10 }),
        makeQuestion({ id: "q3", correctAnswer: 2, points: 10 }),
      ];
      const answers = { q1: 1, q2: 1, q3: 2 };

      const result = gradeQuiz(questions, answers);

      expect(result.score).toBe(20);
      expect(result.totalPoints).toBe(30);
      expect(result.percentage).toBe(67); // Math.round(20/30 * 100)
    });

    it("handles unanswered questions (missing from answers map)", () => {
      const questions = [
        makeQuestion({ id: "q1", correctAnswer: 1, points: 10 }),
        makeQuestion({ id: "q2", correctAnswer: 0, points: 10 }),
      ];
      const answers = { q1: 1 }; // q2 not answered

      const result = gradeQuiz(questions, answers);

      expect(result.answers[1].selectedAnswer).toBe(-1);
      expect(result.answers[1].isCorrect).toBe(false);
      expect(result.score).toBe(10);
    });

    it("handles empty questions array", () => {
      const result = gradeQuiz([], {});

      expect(result.score).toBe(0);
      expect(result.totalPoints).toBe(0);
      expect(result.percentage).toBe(0);
      expect(result.answers).toHaveLength(0);
    });

    it("records correct pointsEarned per answer", () => {
      const questions = [
        makeQuestion({ id: "q1", correctAnswer: 0, points: 5 }),
        makeQuestion({ id: "q2", correctAnswer: 1, points: 15 }),
      ];
      const answers = { q1: 0, q2: 0 };

      const result = gradeQuiz(questions, answers);

      expect(result.answers[0].pointsEarned).toBe(5);
      expect(result.answers[1].pointsEarned).toBe(0);
    });
  });

  describe("getBestScore", () => {
    it("returns the highest score from multiple attempts", () => {
      const attempts = [
        { score: 70 },
        { score: 90 },
        { score: 80 },
      ] as IQuizAttempt[];

      expect(getBestScore(attempts)).toBe(90);
    });

    it("returns 0 for empty attempts array", () => {
      expect(getBestScore([])).toBe(0);
    });

    it("returns the score for a single attempt", () => {
      expect(getBestScore([{ score: 55 }] as IQuizAttempt[])).toBe(55);
    });
  });

  describe("isAttemptValid", () => {
    it("returns true when no time limit is set", () => {
      const startedAt = new Date(Date.now() - 999999999);
      expect(isAttemptValid(startedAt)).toBe(true);
    });

    it("returns true when time limit is 0", () => {
      const startedAt = new Date(Date.now() - 999999999);
      expect(isAttemptValid(startedAt, 0)).toBe(true);
    });

    it("returns true when within time limit", () => {
      const startedAt = new Date(Date.now() - 5 * 60 * 1000); // 5 minutes ago
      expect(isAttemptValid(startedAt, 10)).toBe(true); // 10 minute limit
    });

    it("returns false when past time limit", () => {
      const startedAt = new Date(Date.now() - 15 * 60 * 1000); // 15 minutes ago
      expect(isAttemptValid(startedAt, 10)).toBe(false); // 10 minute limit
    });

    it("returns true exactly at the limit boundary", () => {
      const startedAt = new Date(Date.now() - 10 * 60 * 1000); // exactly 10 minutes ago
      expect(isAttemptValid(startedAt, 10)).toBe(true); // <= comparison
    });
  });

  describe("getRemainingTime", () => {
    it("returns null when no time limit is set", () => {
      expect(getRemainingTime(new Date())).toBeNull();
    });

    it("returns null when time limit is 0", () => {
      expect(getRemainingTime(new Date(), 0)).toBeNull();
    });

    it("returns remaining seconds when within limit", () => {
      const startedAt = new Date(Date.now() - 5 * 60 * 1000); // 5 minutes ago
      const remaining = getRemainingTime(startedAt, 10); // 10 minute limit

      expect(remaining).not.toBeNull();
      // Should be approximately 300 seconds (5 minutes remaining)
      expect(remaining!).toBeGreaterThanOrEqual(298);
      expect(remaining!).toBeLessThanOrEqual(301);
    });

    it("returns 0 when past the time limit", () => {
      const startedAt = new Date(Date.now() - 15 * 60 * 1000); // 15 minutes ago
      const remaining = getRemainingTime(startedAt, 10);

      expect(remaining).toBe(0);
    });
  });

  describe("shuffleArray", () => {
    it("returns a new array (not the same reference)", () => {
      const original = [1, 2, 3, 4, 5];
      const shuffled = shuffleArray(original);

      expect(shuffled).not.toBe(original);
    });

    it("preserves all elements", () => {
      const original = [1, 2, 3, 4, 5];
      const shuffled = shuffleArray(original);

      expect(shuffled.sort()).toEqual(original.sort());
    });

    it("does not modify the original array", () => {
      const original = [1, 2, 3, 4, 5];
      const copy = [...original];
      shuffleArray(original);

      expect(original).toEqual(copy);
    });

    it("handles empty array", () => {
      expect(shuffleArray([])).toEqual([]);
    });

    it("handles single element array", () => {
      expect(shuffleArray([42])).toEqual([42]);
    });
  });

  describe("stripQuizQuestionAnswers", () => {
    it("removes correctAnswer and explanation while preserving student-visible fields", () => {
      const questions = [
        makeQuestion({
          id: "q1",
          question: "Capital of France?",
          options: ["London", "Paris", "Berlin"],
          correctAnswer: 1,
          explanation: "Paris is the capital of France.",
          points: 5,
        }),
      ];

      const stripped = stripQuizQuestionAnswers(questions);

      expect(stripped).toEqual([
        {
          id: "q1",
          question: "Capital of France?",
          options: ["London", "Paris", "Berlin"],
          points: 5,
        },
      ]);
      expect(stripped[0]).not.toHaveProperty("correctAnswer");
      expect(stripped[0]).not.toHaveProperty("explanation");
    });
  });

  describe("sanitizeSubmissionForViewer", () => {
    const startedAt = new Date("2026-01-01T00:00:00Z");
    const completedAt = new Date("2026-01-01T00:05:00Z");

    function makeSubmission() {
      const raw = {
        _id: "sub1",
        status: "graded",
        grade: 10,
        bestScore: 10,
        quizAttempts: [
          {
            attemptNumber: 1,
            score: 10,
            startedAt,
            completedAt,
            answers: [
              {
                questionId: "q1",
                selectedAnswer: 1,
                isCorrect: true,
                pointsEarned: 10,
              },
            ],
          },
        ] as IQuizAttempt[],
        toObject() {
          return {
            _id: this._id,
            status: this.status,
            grade: this.grade,
            bestScore: this.bestScore,
            quizAttempts: this.quizAttempts.map((a) => ({ ...a })),
          };
        },
      };
      return raw;
    }

    it("strips per-question answers for non-editors when showCorrectAnswers is false", () => {
      const submission = makeSubmission();
      const result = sanitizeSubmissionForViewer(
        submission,
        {
          assignmentType: "quiz",
          isPublished: true,
          quizSettings: { shuffleQuestions: false, showCorrectAnswers: false },
        },
        false
      ) as Record<string, unknown>;

      const attempts = result.quizAttempts as Record<string, unknown>[];
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toEqual({
        attemptNumber: 1,
        score: 10,
        startedAt,
        completedAt,
      });
      expect(attempts[0]).not.toHaveProperty("answers");
    });

    it("keeps full attempts for editors even when showCorrectAnswers is false", () => {
      const submission = makeSubmission();
      const result = sanitizeSubmissionForViewer(
        submission,
        {
          assignmentType: "quiz",
          isPublished: true,
          quizSettings: { shuffleQuestions: false, showCorrectAnswers: false },
        },
        true
      );

      expect(result).toBe(submission);
      expect((result as typeof submission).quizAttempts[0].answers).toHaveLength(1);
    });

    it("keeps full attempts for non-editors when showCorrectAnswers is true on published quiz", () => {
      const submission = makeSubmission();
      const result = sanitizeSubmissionForViewer(
        submission,
        {
          assignmentType: "quiz",
          isPublished: true,
          quizSettings: { shuffleQuestions: false, showCorrectAnswers: true },
        },
        false
      );

      expect(result).toBe(submission);
      expect((result as typeof submission).quizAttempts[0].answers[0].isCorrect).toBe(true);
    });

    it("strips answers for non-editors when assignment is unpublished or missing", () => {
      const unpublished = sanitizeSubmissionForViewer(
        makeSubmission(),
        {
          assignmentType: "quiz",
          isPublished: false,
          quizSettings: { shuffleQuestions: false, showCorrectAnswers: true },
        },
        false
      ) as { quizAttempts: Record<string, unknown>[] };
      expect(unpublished.quizAttempts[0]).not.toHaveProperty("answers");

      const missing = sanitizeSubmissionForViewer(
        makeSubmission(),
        null,
        false
      ) as { quizAttempts: Record<string, unknown>[] };
      expect(missing.quizAttempts[0]).not.toHaveProperty("answers");
    });

    it("leaves non-quiz submissions without attempts untouched", () => {
      const standard = {
        _id: "sub2",
        status: "submitted",
        content: "Essay text",
        quizAttempts: [] as IQuizAttempt[],
      };

      const result = sanitizeSubmissionForViewer(
        standard,
        { assignmentType: "standard", isPublished: true },
        false
      );

      expect(result).toBe(standard);
    });

    it("strips draft and draftRevision for non-editors even when showCorrectAnswers is true", () => {
      const submission = {
        _id: "sub-draft",
        status: "draft",
        quizAttempts: [
          {
            attemptNumber: 1,
            draftRevision: 3,
            draft: [{ questionId: "q1", selectedAnswer: 1 }],
            score: 0,
            startedAt,
            answers: [],
          },
        ] as IQuizAttempt[],
      };

      const openResult = sanitizeSubmissionForViewer(
        submission,
        {
          assignmentType: "quiz",
          isPublished: true,
          quizSettings: { shuffleQuestions: false, showCorrectAnswers: true },
        },
        false
      ) as { quizAttempts: Record<string, unknown>[] };

      expect(openResult.quizAttempts[0]).not.toHaveProperty("draft");
      expect(openResult.quizAttempts[0]).not.toHaveProperty("draftRevision");

      const hiddenResult = sanitizeSubmissionForViewer(
        submission,
        {
          assignmentType: "quiz",
          isPublished: true,
          quizSettings: { shuffleQuestions: false, showCorrectAnswers: false },
        },
        false
      ) as { quizAttempts: Record<string, unknown>[] };

      expect(hiddenResult.quizAttempts[0]).not.toHaveProperty("draft");
      expect(hiddenResult.quizAttempts[0]).not.toHaveProperty("draftRevision");
      expect(hiddenResult.quizAttempts[0]).not.toHaveProperty("answers");
    });

    it("applies scaled displayedGrade to legacy unscaled quiz submissions for viewers and editors", () => {
      const legacy = {
        _id: "sub-legacy",
        status: "graded",
        grade: 1,
        bestScore: 1,
        quizAttempts: [
          {
            attemptNumber: 1,
            score: 1,
            startedAt,
            completedAt,
            answers: [
              { questionId: "q1", selectedAnswer: 1, isCorrect: true, pointsEarned: 1 },
            ],
          },
        ] as IQuizAttempt[],
      };
      const quiz = {
        assignmentType: "quiz" as const,
        isPublished: true,
        points: 100,
        questions: [{ points: 1 }, { points: 2 }],
        quizSettings: { shuffleQuestions: false, showCorrectAnswers: false },
      };

      const studentView = sanitizeSubmissionForViewer(legacy, quiz, false) as Record<string, unknown>;
      expect(studentView.grade).toBe(33.33);
      expect((studentView.quizAttempts as Record<string, unknown>[])[0]).not.toHaveProperty("answers");

      const editorView = sanitizeSubmissionForViewer(legacy, quiz, true) as Record<string, unknown>;
      expect(editorView.grade).toBe(33.33);
      expect((editorView.quizAttempts as IQuizAttempt[])[0].answers).toHaveLength(1);
    });
  });

  describe("grade scaling, finishQuiz, and expired finalization", () => {
    it("scales raw quiz points to assignment points cleanly", () => {
      expect(assignmentScore(10, 10, 100)).toBe(100);
      expect(assignmentScore(1, 3, 50)).toBe(16.67);
      expect(assignmentScore(2, 3, 100)).toBe(66.67);
      expect(assignmentScore(1, 3, 100)).toBe(33.33);
      expect(assignmentScore(3, 5, 25)).toBe(15);
      expect(assignmentScore(0, 5, 100)).toBe(0);
      expect(assignmentScore(5, 5, 0)).toBe(0);
      expect(assignmentScore(0, 0, 100)).toBe(0);
    });

    it("keeps best scaled grade across retries, marks gradeScaled=true, and preserves manual grades", () => {
      const questions: IQuizQuestion[] = [
        makeQuestion({ id: "q1", correctAnswer: 1, points: 1 }),
        makeQuestion({ id: "q2", correctAnswer: 0, points: 2 }),
      ];
      const assignment = { questions, points: 60 };

      const firstAttempt: IQuizAttempt = {
        attemptNumber: 1,
        startedAt: new Date(),
        score: 0,
        answers: [],
        draftRevision: 2,
        draft: [{ questionId: "q1", selectedAnswer: 1 }],
      };
      const submission: Partial<ISubmission> & {
        quizAttempts: IQuizAttempt[];
        status: ISubmission["status"];
      } = {
        quizAttempts: [firstAttempt],
        status: "draft",
      };

      // First attempt from saved draft: 1/3 -> 20/60
      finishQuiz(submission, assignment, firstAttempt);
      expect(firstAttempt.score).toBe(1);
      expect(firstAttempt.draft).toBeUndefined();
      expect(firstAttempt.draftRevision).toBeUndefined();
      expect(submission.bestScore).toBe(1);
      expect(submission.grade).toBe(20);
      expect(submission.gradeScaled).toBe(true);
      expect(submission.status).toBe("graded");

      // Second attempt scores higher: 3/3 -> 60/60
      const secondAttempt: IQuizAttempt = {
        attemptNumber: 2,
        startedAt: new Date(),
        score: 0,
        answers: [],
      };
      submission.quizAttempts.push(secondAttempt);
      finishQuiz(submission, assignment, secondAttempt, { q1: 1, q2: 0 });
      expect(submission.bestScore).toBe(3);
      expect(submission.grade).toBe(60);

      // Instructor manually overrides grade -> subsequent attempts must NOT overwrite it
      const manualGradedAt = new Date("2026-02-01T00:00:00Z");
      submission.grade = 55;
      submission.gradedBy = "teacher-1" as unknown as ISubmission["gradedBy"];
      submission.gradedAt = manualGradedAt;

      const thirdAttempt: IQuizAttempt = {
        attemptNumber: 3,
        startedAt: new Date(),
        score: 0,
        answers: [],
      };
      submission.quizAttempts.push(thirdAttempt);
      finishQuiz(submission, assignment, thirdAttempt, { q1: 0, q2: 1 });
      expect(submission.grade).toBe(55);
      expect(submission.gradedAt).toBe(manualGradedAt);
      expect(submission.bestScore).toBe(3);
    });

    it("scales legacy raw quiz grades once on read and never rescales gradeScaled=true or manual grades", () => {
      const quiz = {
        assignmentType: "quiz" as const,
        points: 100,
        questions: [{ points: 10 }],
      };

      // Legacy raw record (no gradeScaled, no gradedBy, grade === bestScore)
      const legacy = { grade: 7, bestScore: 7 } as ISubmission;
      expect(displayedGrade(legacy, quiz)).toBe(70);
      expect(legacy.grade).toBe(7); // not mutated
      expect(displayedGrade(legacy, quiz)).toBe(70); // idempotent on repeated reads

      // Legacy record missing bestScore falls back to completed attempts
      const noBest = {
        grade: 3,
        quizAttempts: [{ score: 3, completedAt: new Date() }],
      } as unknown as ISubmission;
      expect(
        displayedGrade(noBest, {
          assignmentType: "quiz",
          points: 50,
          questions: [{ points: 4 }],
        })
      ).toBe(37.5);
      expect(quizBestScore(noBest)).toBe(3);

      // Explicit gradeScaled marker prevents double-scaling even if assignment.points changed
      // after a quiz where points originally equaled total question points (grade === bestScore)
      const newScaled = {
        grade: 7,
        bestScore: 7,
        gradeScaled: true,
      } as ISubmission;
      expect(displayedGrade(newScaled, quiz)).toBe(7);

      // Instructor override is always preserved
      const manual = {
        grade: 7,
        bestScore: 7,
        gradedBy: "teacher" as unknown as ISubmission["gradedBy"],
      } as ISubmission;
      expect(displayedGrade(manual, quiz)).toBe(7);
    });

    it("scales a converted quiz's legacy grade and never exceeds the assignment points", () => {
      const legacy = { grade: 30, bestScore: 30 } as ISubmission;
      // No assignmentType: the quiz has since been converted to another type
      expect(displayedGrade(legacy, { points: 100, questions: [{ points: 40 }] })).toBe(75);
      // Questions removed since grading
      expect(displayedGrade(legacy, { points: 100, questions: [{ points: 10 }] })).toBe(100);
    });

    it("detects expired attempts and retries finalizeExpiredQuiz on VersionError", async () => {
      const assignment = {
        points: 90,
        quizSettings: { timeLimit: 1, shuffleQuestions: false, showCorrectAnswers: false },
        questions: [
          makeQuestion({ id: "q1", correctAnswer: 1, points: 2 }),
          makeQuestion({ id: "q2", correctAnswer: 0, points: 1 }),
        ],
      } as IAssignment;

      const versionErr = Object.assign(new Error("conflict"), { name: "VersionError" });
      const firstSave = jest.fn().mockRejectedValueOnce(versionErr);
      const staleSub = {
        _id: "sub-1",
        status: "draft",
        quizAttempts: [
          {
            attemptNumber: 1,
            startedAt: new Date(Date.now() - 120_000),
            score: 0,
            answers: [],
            draft: [],
          },
        ],
        save: firstSave,
      } as unknown as ISubmission;

      const freshSave = jest.fn().mockResolvedValue(undefined);
      const freshSub = {
        _id: "sub-1",
        status: "draft",
        quizAttempts: [
          {
            attemptNumber: 1,
            startedAt: new Date(Date.now() - 120_000),
            score: 0,
            answers: [],
            draft: [{ questionId: "q1", selectedAnswer: 1 }],
          },
        ],
        save: freshSave,
      } as unknown as ISubmission;

      expect(expiredAttempt(staleSub, assignment)).toBeDefined();
      expect(savedAnswers(freshSub.quizAttempts![0])).toEqual({ q1: 1 });

      const result = await finalizeExpiredQuiz(staleSub, assignment, async () => freshSub);
      expect(firstSave).toHaveBeenCalledTimes(1);
      expect(freshSave).toHaveBeenCalledTimes(1);
      expect(result).toBe(freshSub);
      expect(result.grade).toBe(60); // 2/3 of 90
      expect(result.gradeScaled).toBe(true);
      expect(result.status).toBe("graded");
    });
  });
});
