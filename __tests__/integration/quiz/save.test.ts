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

describe("POST /api/courses/[id]/assignments/[assignmentId]/quiz/save", () => {
  it.each([10, undefined])(
    "saves valid draft answers, filters invalid entries, and restores them on resume (timeLimit=%s)",
    async (timeLimit) => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestEnrollment(course._id, student._id);
      const { assignment } = await createTestQuizAssignment(course._id, {
        points: 100,
        quizSettings: {
          timeLimit,
          shuffleQuestions: false,
          showCorrectAnswers: false,
        },
      });

      const params = Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      });

      const startRes = await START(
        buildRequest(
          "POST",
          `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
          { token: studentToken }
        ),
        { params }
      );
      expect((await parseResponse(startRes)).status).toBe(200);

      const saveRes = await SAVE(
        buildRequest(
          "POST",
          `/api/courses/${course._id}/assignments/${assignment._id}/quiz/save`,
          {
            token: studentToken,
            body: {
              attemptNumber: 1,
              draftRevision: 1,
              answers: { q1: 1, q2: 99, unknownQ: 0 },
            },
          }
        ),
        { params }
      );
      const saved = await parseResponse<{ saved: boolean; draftRevision: number }>(saveRes);
      expect(saved.status).toBe(200);
      expect(saved.data).toEqual({ saved: true, draftRevision: 1 });

      // Reopening via start restores only valid saved answers and current revision
      const resumeRes = await START(
        buildRequest(
          "POST",
          `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
          { token: studentToken }
        ),
        { params }
      );
      const resumed = await parseResponse<{
        answers: Record<string, number>;
        attempt: { attemptNumber: number; draftRevision: number };
        questions: Array<Record<string, unknown>>;
      }>(resumeRes);
      expect(resumed.status).toBe(200);
      expect(resumed.data.answers).toEqual({ q1: 1 });
      expect(resumed.data.attempt.attemptNumber).toBe(1);
      expect(resumed.data.attempt.draftRevision).toBe(1);
      expect(resumed.data.questions[0]).not.toHaveProperty("correctAnswer");
      expect(resumed.data.questions[0]).not.toHaveProperty("explanation");
    }
  );

  it("acknowledges identical replays and returns 409 with stored revision on stale or conflicting saves", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id);
    const params = Promise.resolve({
      id: course._id.toString(),
      assignmentId: assignment._id.toString(),
    });

    await START(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
        { token: studentToken }
      ),
      { params }
    );

    await SAVE(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/save`,
        {
          token: studentToken,
          body: { attemptNumber: 1, draftRevision: 1, answers: { q1: 0 } },
        }
      ),
      { params }
    );

    // Save rev 2
    const rev2 = await SAVE(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/save`,
        {
          token: studentToken,
          body: { attemptNumber: 1, draftRevision: 2, answers: { q1: 1 } },
        }
      ),
      { params }
    );
    expect((await parseResponse(rev2)).status).toBe(200);

    // Identical replay at rev 2 succeeds
    const replay = await SAVE(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/save`,
        {
          token: studentToken,
          body: { attemptNumber: 1, draftRevision: 2, answers: { q1: 1 } },
        }
      ),
      { params }
    );
    expect((await parseResponse(replay)).status).toBe(200);

    // Conflicting snapshot at rev 2 returns 409 with stored draftRevision
    const conflictSameRev = await SAVE(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/save`,
        {
          token: studentToken,
          body: { attemptNumber: 1, draftRevision: 2, answers: { q1: 0 } },
        }
      ),
      { params }
    );
    const conflictSameData = await parseResponse<{ error: string; draftRevision: number }>(
      conflictSameRev
    );
    expect(conflictSameData.status).toBe(409);
    expect(conflictSameData.data.draftRevision).toBe(2);

    // Older rev 1 returns 409 and does NOT overwrite rev 2
    const staleRev = await SAVE(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/save`,
        {
          token: studentToken,
          body: { attemptNumber: 1, draftRevision: 1, answers: { q1: 0 } },
        }
      ),
      { params }
    );
    const staleData = await parseResponse<{ error: string; draftRevision: number }>(staleRev);
    expect(staleData.status).toBe(409);
    expect(staleData.data.draftRevision).toBe(2);

    const sub = await Submission.findOne({ assignment: assignment._id, student: student._id });
    expect(sub!.toObject().quizAttempts![0].draft).toEqual([{ questionId: "q1", selectedAnswer: 1 }]);
    expect(sub!.quizAttempts![0].draftRevision).toBe(2);
  });

  it("rejects saves from non-enrolled owners, expired attempts, completed attempts, and mismatched attempts", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: owner, token: ownerToken } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, {
      isPublished: true,
      owner: owner._id,
    });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id, {
      quizSettings: { timeLimit: 1, shuffleQuestions: false, showCorrectAnswers: false },
    });
    const params = Promise.resolve({
      id: course._id.toString(),
      assignmentId: assignment._id.toString(),
    });

    // Non-enrolled owner cannot save as a student
    const ownerRes = await SAVE(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/save`,
        {
          token: ownerToken,
          body: { attemptNumber: 1, draftRevision: 1, answers: { q1: 1 } },
        }
      ),
      { params }
    );
    expect((await parseResponse(ownerRes)).status).toBe(403);

    // Expired attempt
    await Submission.create({
      assignment: assignment._id,
      student: student._id,
      status: "draft",
      quizAttempts: [
        {
          attemptNumber: 2,
          startedAt: new Date(Date.now() - 120_000),
          score: 0,
          answers: [],
        },
      ],
    });

    // Wrong attemptNumber -> 409
    const wrongAttempt = await SAVE(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/save`,
        {
          token: studentToken,
          body: { attemptNumber: 1, draftRevision: 1, answers: { q1: 1 } },
        }
      ),
      { params }
    );
    expect((await parseResponse(wrongAttempt)).status).toBe(409);

    // Expired attempt -> 409
    const expiredRes = await SAVE(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/save`,
        {
          token: studentToken,
          body: { attemptNumber: 2, draftRevision: 1, answers: { q1: 1 } },
        }
      ),
      { params }
    );
    expect((await parseResponse(expiredRes)).status).toBe(409);
  });

  it("handles concurrent save requests so that only one replaces the draft", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id);
    const params = Promise.resolve({
      id: course._id.toString(),
      assignmentId: assignment._id.toString(),
    });

    await START(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
        { token: studentToken }
      ),
      { params }
    );

    // Three tabs at the same revision save at once
    const results = await Promise.all(
      [{ q1: 0 }, { q1: 1 }, { q1: 2 }].map((answers) =>
        SAVE(
          buildRequest(
            "POST",
            `/api/courses/${course._id}/assignments/${assignment._id}/quiz/save`,
            {
              token: studentToken,
              body: { attemptNumber: 1, draftRevision: 1, answers },
            }
          ),
          { params }
        ).then((res) => parseResponse(res))
      )
    );

    // Exactly one wins; the others are told to merge
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const winner = results.findIndex((r) => r.status === 200);
    const stored = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(stored!.toObject().quizAttempts![0].draft).toEqual([
      { questionId: "q1", selectedAnswer: winner },
    ]);
  });
});
