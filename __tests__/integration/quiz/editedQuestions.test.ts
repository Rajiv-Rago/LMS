/** Editing a quiz must not move grades that were already awarded. */
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestEnrollment,
  createTestQuizAssignment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { POST as START } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/start/route";
import { POST as SUBMIT } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/submit/route";
import { GET as STATUS } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/route";
import { GET as DETAIL } from "@/app/api/courses/[id]/assignments/[assignmentId]/route";
import { GET as GRADES } from "@/app/api/courses/[id]/grades/route";
import { GET as GRADEBOOK } from "@/app/api/courses/[id]/gradebook/route";
import { GET as EXPORT } from "@/app/api/users/me/export/route";
import Assignment from "@/lib/models/Assignment";
import Submission from "@/lib/models/Submission";

beforeAll(async () => {
  await connectTestDb();
}, 30000);
afterEach(async () => {
  await clearTestDb();
});
afterAll(async () => {
  await disconnectTestDb();
}, 30000);

const question = (id: string) => ({
  id,
  question: id,
  options: ["no", "yes"],
  correctAnswer: 1,
  points: 5,
  explanation: "",
});

async function setup() {
  const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
  const { user: student, token } = await createTestUser({ role: "user" });
  const { course } = await createTestCourse(teacher._id, { isPublished: true });
  await createTestEnrollment(course._id, student._id);
  const { assignment } = await createTestQuizAssignment(course._id, {
    points: 100,
    questions: [question("a"), question("b")],
    quizSettings: { timeLimit: 1, shuffleQuestions: false, showCorrectAnswers: false },
  });
  const ids = { id: course._id.toString(), assignmentId: assignment._id.toString() };
  const params = () => ({ params: Promise.resolve(ids) });
  const get = (t: string) => buildRequest("GET", "/api/x", { token: t });

  const start = async () =>
    START(buildRequest("POST", "/api/start", { token }), params());
  const submit = async (attemptNumber: number, answers: Record<string, number>) =>
    (
      await parseResponse<{ score: number; bestScore: number; percentage: number }>(
        await SUBMIT(
          buildRequest("POST", "/api/submit", {
            token,
            body: { attemptNumber, answers },
          }),
          params()
        )
      )
    ).data;

  /** The grade and per-attempt scores as every reader reports them */
  const views = async () => {
    const status = (
      await parseResponse<{ bestScore: number; attempts: Array<{ score: number }> }>(
        await STATUS(get(token), params())
      )
    ).data;
    const grades = (
      await parseResponse<{ grades: Array<{ submission: { grade: number } }> }>(
        await GRADES(get(token), params())
      )
    ).data;
    const gradebook = (
      await parseResponse<{ gradebook: Array<{ grades: Array<{ grade: number }> }> }>(
        await GRADEBOOK(get(teacherToken), params())
      )
    ).data;
    type Sub = { grade: number; bestScore: number; quizAttempts: Array<{ score: number }> };
    const detail = (
      await parseResponse<{ submission: Sub }>(await DETAIL(get(token), params()))
    ).data.submission;
    const exported = (
      await parseResponse<{ submissions: Sub[] }>(await EXPORT(get(token)))
    ).data.submissions[0];
    return {
      grades: [
        status.bestScore,
        grades.grades[0].submission.grade,
        gradebook.gradebook[0].grades[0].grade,
        detail.grade,
        detail.bestScore,
        exported.grade,
        exported.bestScore,
      ],
      attempts: [status.attempts, detail.quizAttempts, exported.quizAttempts].map(
        (list) => list.map((a) => a.score)
      ),
    };
  };
  const setQuestions = (ids: string[]) =>
    Assignment.updateOne({ _id: assignment._id }, { questions: ids.map(question) });
  const stored = () => Submission.findOne({ assignment: assignment._id });
  return { assignment, student, start, submit, views, setQuestions, stored };
}

const all = (value: number) => Array(7).fill(value);

it("keeps 5/10 at 50 when questions are removed, through a zero-score retake", async () => {
  const quiz = await setup();
  await quiz.start();
  await quiz.submit(1, { a: 1, b: 0 });
  expect(await quiz.views()).toEqual({ grades: all(50), attempts: [[50], [50], [50]] });

  await quiz.setQuestions(["a"]);
  expect(await quiz.views()).toEqual({ grades: all(50), attempts: [[50], [50], [50]] });
  expect(await quiz.submit(1, { a: 1 })).toMatchObject({ score: 50, percentage: 50 });

  await quiz.start();
  expect(await quiz.submit(2, { a: 0 })).toMatchObject({ score: 0, bestScore: 50 });
  expect((await quiz.stored())!.grade).toBe(50);
  expect((await quiz.views()).attempts[0]).toEqual([50, 0]);
});

it("does not lower a grade when questions are added, with a retake finalized by a read", async () => {
  const quiz = await setup();
  await quiz.start();
  await quiz.submit(1, { a: 1, b: 0 });
  await quiz.setQuestions(["a", "b", "c", "d"]);
  await quiz.start();
  await Submission.updateOne(
    { assignment: quiz.assignment._id },
    { "quizAttempts.1.startedAt": new Date(Date.now() - 120_000) }
  );

  // The first read grades the expired retake: 0 of 20
  expect(await quiz.views()).toEqual({
    grades: all(50),
    attempts: [[50, 0], [50, 0], [50, 0]],
  });
  expect((await quiz.stored())!.grade).toBe(50);
});

it("compares attempts by their own fraction", async () => {
  const quiz = await setup();
  await quiz.start();
  await quiz.submit(1, { a: 1, b: 0 }); // 5/10
  await quiz.setQuestions(["a"]);
  await quiz.start();
  await quiz.submit(2, { a: 1 }); // 5/5: same raw score, better fraction

  expect((await quiz.views()).grades).toEqual(all(100));
});

it("keeps the percentage when the assignment's points change", async () => {
  const quiz = await setup();
  await quiz.start();
  await quiz.submit(1, { a: 1, b: 0 });
  await Assignment.updateOne({ _id: quiz.assignment._id }, { points: 40 });

  expect(await quiz.views()).toEqual({ grades: all(20), attempts: [[20], [20], [20]] });
});

it("pins an old attempt's total when a retake is graded", async () => {
  const quiz = await setup();
  await Submission.create({
    assignment: quiz.assignment._id,
    student: quiz.student._id,
    status: "graded",
    grade: 5,
    bestScore: 5,
    quizAttempts: [
      { attemptNumber: 1, score: 5, answers: [], startedAt: new Date(), completedAt: new Date() },
    ],
  });
  await quiz.start();
  await quiz.submit(2, {});
  await quiz.setQuestions(["a"]);

  expect((await quiz.views()).grades).toEqual(all(50));
});
