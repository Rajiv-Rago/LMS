# Quizzes and grading

Quiz routes live under `app/api/courses/[id]/assignments/[assignmentId]/quiz/`: status (`route.ts`), `start`, `save` and `submit`. Scoring is in `lib/utils/quizGrader.ts`. See [access.md](access.md) for who may read or submit.

## Answer keys

Non-editors never receive correct answers or explanations from assignment lists, assignment detail, quiz status, start or resume. After submitting, they get them, with per-question results, only when `showCorrectAnswers` is on. Editors always get them.

- Enforced in: `stripQuizQuestionAnswers` and `sanitizeSubmissionForViewer`.
- Tested in: `__tests__/integration/assignments/crud.test.ts` ("strips quiz answers for students"), `__tests__/integration/quiz/submit.test.ts` ("omits detailed answers when showCorrectAnswers is disabled").

## Attempts

Attempts are unlimited. Starting while one is unfinished resumes it with its saved answers. The quiz must be published.

- Enforced in: `quiz/start/route.ts`.
- Tested in: `__tests__/integration/quiz/start.test.ts` ("resumes existing incomplete attempt instead of creating new", "handles concurrent start requests without creating duplicate attempts or failing").

## Saving and conflicts

Answers are saved as they are picked. Each edit must be the next `draftRevision`; an exact repeat is acknowledged. Anything else gets 409 with the stored draft. The page sends one request at a time, merges its unsaved picks into the stored draft and retries once. An in-time submit follows the same rule. Quiz and grading writes are version-checked, so keep `__v` in any submission query whose result is saved.

- Enforced in: `checkDraftRevision`, `lib/utils/quizSync.ts`, `quiz/save/route.ts`, `optimisticConcurrency` in `lib/models/Submission.ts`.
- Tested in: `__tests__/integration/quiz/save.test.ts` ("acknowledges identical replays and returns 409 with stored revision on stale or conflicting saves"), `__tests__/integration/quiz/twoClients.test.ts` ("merges its own pick into the newer draft instead of replacing it"), `lib/utils/quizSync.test.ts` ("sends one save at a time with the next revision, then the latest answers"), `app/(dashboard)/courses/[id]/assignments/[assignmentId]/quiz/page.test.tsx` ("shows answers as unsaved while offline and saves them when the connection returns").

## Timed expiry

The server's deadline decides. A late submit is graded from the saved draft and ignores the answers sent with it. An expired attempt is also graded when next read (quiz status, assignment or submission detail, grades, gradebook, or a new start). Submitting a finished attempt again returns the same result.

- Enforced in: `finalizeExpiredQuiz`, `quiz/submit/route.ts`, `components/quiz/QuizTimer.tsx`.
- Tested in: `__tests__/integration/quiz/submit.test.ts` ("grades an expired attempt only from its saved draft answers and ignores late submitted answers", "returns the completed result without re-grading when submitted twice"), `__tests__/integration/assignments/grades-and-gradebook.test.ts` ("grades an expired attempt once when grades and gradebook read it together"), `components/quiz/QuizTimer.test.tsx` ("ignores changes to the device clock").

## Quizzes without questions

A quiz with no questions counts as unpublished for everyone but editors, whatever is stored: it is missing from assignment lists and detail, quiz status and start, grades, gradebook columns and totals, and tutor context. Editors see it, with an empty question list. Publishing one is refused, and removing the last question of a published quiz makes it a draft. An unfinished attempt on an emptied quiz is not graded, and stored attempts and grades are not changed. Course generation creates module tests as drafts.

- Enforced in: `lib/utils/quizAvailability.ts`, `expiredAttempt`, the assignment routes under `app/api/courses/[id]/assignments/`, and `ai.generate-syllabus` in `lib/queue/handlers/aiGeneration.ts`.
- Tested in: `__tests__/integration/quiz/emptyQuiz.test.ts` ("is hidden from learners wherever assignments are read or started", "is left out of gradebook columns and totals", "goes back to draft when its last question is removed, keeping attempts and grades", "does not grade an expired attempt left on it"), `lib/ai/services/tutorContext.test.ts` ("treats a quiz with no questions as unpublished for non-editors"), `__tests__/integration/queue/aiGeneration.test.ts`.

## Scaling and points changes

An attempt scores as its share of the question points it was graded against, on the assignment's points. The best share counts. Changing the assignment's points keeps the percentage. Editing questions does not move earlier results.

- Enforced in: `attemptScore`, `bestScaledScore`, `finishQuiz`.
- Tested in: `__tests__/integration/quiz/editedQuestions.test.ts` ("keeps the percentage when the assignment's points change", "compares attempts by their own fraction", "pins an old attempt's total when a retake is graded").

## Manual and legacy grades

A grade with `gradedBy` is shown exactly as entered and is never replaced by automatic grading. Older unscaled grades are scaled when read, only when the stored grade equals the raw best score; the database is not rewritten by reading.

- Enforced in: `displayedGrade`, `finishQuiz`.
- Tested in: `__tests__/integration/quiz/submit.test.ts` ("never overwrites an instructor manual grade when submitting or finalizing a quiz"), `lib/utils/quizGrader.test.ts` ("scales legacy raw quiz grades once on read and never rescales gradeScaled=true or manual grades").

## Grading

Editors grade submissions in `submitted` status. A concurrent change gets 409.

- Enforced in: `app/api/courses/[id]/assignments/[assignmentId]/submissions/[submissionId]/route.ts`.
- Tested in: `__tests__/integration/assignments/submissions.test.ts` ("returns 400 when grading a draft submission", "answers 409 when the submission changes during manual grading").

## Known limits

- A finished quiz is already `graded`, so the manual grading endpoint does not accept it.
- Untimed attempts never expire.
- Legacy scaling is inferred from the stored values.
- Attempts stored without a question total are scaled against the current questions until a retake records one.
- Module tests created by course generation start with no questions, and nothing fills them in.
