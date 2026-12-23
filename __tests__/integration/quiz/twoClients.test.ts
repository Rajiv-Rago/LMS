/** Two independently resumed pages, driving the real route handlers. */
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestEnrollment,
  createTestQuizAssignment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { POST as START } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/start/route";
import { POST as SAVE } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/save/route";
import { POST as SUBMIT } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/submit/route";
import Submission from "@/lib/models/Submission";
import { quizSync, type QuizAnswers, type QuizReply } from "@/lib/utils/quizSync";

beforeAll(async () => {
  await connectTestDb();
}, 30000);
afterEach(async () => {
  await clearTestDb();
});
afterAll(async () => {
  await disconnectTestDb();
}, 30000);

async function setup() {
  const { user: teacher } = await createTestUser({ role: "user" });
  const { user: student, token } = await createTestUser({ role: "user" });
  const { course } = await createTestCourse(teacher._id, { isPublished: true });
  await createTestEnrollment(course._id, student._id);
  const { assignment } = await createTestQuizAssignment(course._id);
  const params = () => ({
    params: Promise.resolve({
      id: course._id.toString(),
      assignmentId: assignment._id.toString(),
    }),
  });
  const handlers = { start: START, save: SAVE, submit: SUBMIT };
  const post = async (
    action: keyof typeof handlers,
    body?: Record<string, unknown>
  ): Promise<QuizReply> => {
    const res = await handlers[action](
      buildRequest("POST", `/api/quiz/${action}`, { token, body }),
      params()
    );
    const { status, data } = await parseResponse<QuizReply["data"]>(res);
    return { ok: res.ok, status, data };
  };
  /** A page that has just opened or resumed the quiz */
  const openPage = async () => {
    const started = (await post("start")).data as unknown as {
      answers: QuizAnswers;
      attempt: { draftRevision: number; attemptNumber: number };
    };
    const page = { shown: started.answers, saveError: null as string | null };
    const sync = quizSync({
      revision: started.attempt.draftRevision,
      answers: started.answers,
      send: (action, body) =>
        post(action, {
          ...body,
          attemptNumber: started.attempt.attemptNumber,
        }),
      onAnswers: (merged) => {
        page.shown = merged;
      },
      onSaveError: (reason) => {
        page.saveError = reason;
      },
    });
    return Object.assign(page, sync);
  };
  const stored = async () => {
    const sub = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    return sub!.toObject();
  };
  const draft = async () =>
    Object.fromEntries(
      (await stored()).quizAttempts![0].draft!.map((a) => [
        a.questionId,
        a.selectedAnswer,
      ])
    );
  return { post, openPage, stored, draft };
}

describe("a stale tab saving", () => {
  it("merges its own pick into the newer draft instead of replacing it", async () => {
    const { openPage, draft } = await setup();
    const a = await openPage();
    const b = await openPage();

    await a.pick("q1", 1);
    await b.pick("q2", 2);

    expect(await draft()).toEqual({ q1: 1, q2: 2 });
    expect(b.shown).toEqual({ q1: 1, q2: 2 });
    expect(b.saveError).toBeNull();
  });

  it("cannot overwrite by making several picks in a row", async () => {
    const { openPage, draft } = await setup();
    const a = await openPage();
    const b = await openPage();

    await a.pick("q1", 1);
    await a.pick("q1", 3);
    await Promise.all([b.pick("q2", 2), b.pick("q3", 0)]);

    expect(await draft()).toEqual({ q1: 3, q2: 2, q3: 0 });
  });

  it("requires a revision, and returns only the student's draft on conflict", async () => {
    const { post } = await setup();
    await post("start");

    const missing = await post("save", { attemptNumber: 1, answers: { q1: 0 } });
    expect(missing.status).toBe(400);

    await post("save", { attemptNumber: 1, draftRevision: 1, answers: { q1: 1 } });
    for (const draftRevision of [1, 3]) {
      const conflict = await post("save", {
        attemptNumber: 1,
        draftRevision,
        answers: { q2: 1 },
      });
      expect(conflict.status).toBe(409);
      expect(conflict.data).toEqual({
        error: "Draft conflict",
        draftRevision: 1,
        answers: { q1: 1 },
      });
    }
  });
});

describe("a stale tab submitting", () => {
  it("gets the newer draft merged in and is graded on the result", async () => {
    const { openPage, stored } = await setup();
    const a = await openPage();
    const b = await openPage();

    await a.pick("q1", 1);
    await a.pick("q2", 1);
    const reply = await b.submit();

    expect(reply!.ok).toBe(true);
    expect(b.shown).toEqual({ q1: 1, q2: 1 });
    expect((await stored()).quizAttempts![0].score).toBe(20);
  });

  it("is told to submit again if it still conflicts, and then succeeds", async () => {
    const { openPage, post, stored } = await setup();
    await post("start");
    let other = 0;
    const b = await openPage();
    const a = await openPage();
    // The other tab saves again between B's conflict and B's retry
    let shown: QuizAnswers = {};
    const racing = quizSync({
      revision: 0,
      answers: {},
      send: async (action, body) => {
        await a.pick("q1", other++ % 2);
        return post(action, { ...body, attemptNumber: 1 });
      },
      onAnswers: (merged) => {
        shown = merged;
      },
      onSaveError: () => {},
    });
    await a.pick("q2", 1);

    const first = await racing.submit();
    expect(first!.status).toBe(409);
    expect(first!.data.error).toContain("submit again");
    expect(shown).toMatchObject({ q2: 1 });
    expect((await stored()).quizAttempts![0].completedAt).toBeUndefined();

    const reply = await b.submit();
    expect(reply!.ok).toBe(true);
    expect(b.shown).toMatchObject({ q2: 1 });
    // A repeat from the other tab returns that completed result
    const repeat = await a.submit();
    expect(repeat!.ok).toBe(true);
    expect(repeat!.data).toEqual(reply!.data);
  });
});
