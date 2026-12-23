import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestEnrollment,
  createTestQuizAssignment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { POST } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/submit/route";
import { POST as START } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/start/route";
import { POST as SAVE } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/save/route";
import { GET as GET_ASSIGNMENT } from "@/app/api/courses/[id]/assignments/[assignmentId]/route";
import { GET as GET_SUBMISSION } from "@/app/api/courses/[id]/assignments/[assignmentId]/submissions/[submissionId]/route";
import { GET as GET_SUBMISSIONS } from "@/app/api/courses/[id]/assignments/[assignmentId]/submissions/route";
import Submission from "@/lib/models/Submission";
import Assignment from "@/lib/models/Assignment";
import User from "@/lib/models/User";

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

async function setupQuiz() {
  const { user: teacher } = await createTestUser({ role: "user" });
  const { user: student, token: studentToken } = await createTestUser({ role: "user" });
  const { course } = await createTestCourse(teacher._id, { isPublished: true });
  await createTestEnrollment(course._id, student._id);
  const { assignment } = await createTestQuizAssignment(course._id);

  // Start an attempt
  const startReq = buildRequest(
    "POST",
    `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
    { token: studentToken }
  );
  await START(startReq, {
    params: Promise.resolve({
      id: course._id.toString(),
      assignmentId: assignment._id.toString(),
    }),
  });

  return { teacher, student, studentToken, course, assignment };
}

describe("POST /api/courses/[id]/assignments/[assignmentId]/quiz/submit", () => {
  it("returns 401 for unauthenticated user", async () => {
    const request = buildRequest(
      "POST",
      "/api/courses/000000000000000000000001/assignments/000000000000000000000002/quiz/submit",
      { body: { answers: {} } }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: "000000000000000000000001",
        assignmentId: "000000000000000000000002",
      }),
    });
    const { status } = await parseResponse(response);
    expect(status).toBe(401);
  });

  it("returns 400 when no active attempt exists", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id);

    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
      { token: studentToken, body: { answers: { q1: 1 } } }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status } = await parseResponse(response);
    expect(status).toBe(400);
  });

  it("returns the completed result without re-grading when submitted twice", async () => {
    const { student, studentToken, course, assignment } = await setupQuiz();

    // Submit once with 2 of 3 correct (20/30)
    const req1 = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
      { token: studentToken, body: { attemptNumber: 1, answers: { q1: 1, q2: 0, q3: 2 } } }
    );
    const res1 = await POST(req1, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const first = await parseResponse<{
      score: number;
      bestScore: number;
      attemptNumber: number;
    }>(res1);
    expect(first.status).toBe(200);
    expect(first.data.score).toBe(20);

    const before = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    const firstCompletedAt = before!.quizAttempts![0].completedAt!.getTime();

    // Submit again with different (all-correct) answers — must return the original completed result
    const req2 = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
      { token: studentToken, body: { attemptNumber: 1, answers: { q1: 1, q2: 1, q3: 2 } } }
    );
    const res2 = await POST(req2, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const second = await parseResponse<{
      score: number;
      bestScore: number;
      attemptNumber: number;
    }>(res2);
    expect(second.status).toBe(200);
    expect(second.data.score).toBe(20);
    expect(second.data.bestScore).toBe(20);
    expect(second.data.attemptNumber).toBe(1);

    const after = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(after!.quizAttempts![0].completedAt!.getTime()).toBe(firstCompletedAt);
    expect(after!.quizAttempts![0].score).toBe(20);
  });

  it("grades an expired attempt only from its saved draft answers and ignores late submitted answers", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id, {
      points: 60,
      quizSettings: { timeLimit: 1, shuffleQuestions: false, showCorrectAnswers: true },
    });

    // Expired attempt with 1 of 3 saved (10/30 raw -> 20/60 scaled)
    await Submission.create({
      assignment: assignment._id,
      student: student._id,
      status: "draft",
      quizAttempts: [
        {
          attemptNumber: 1,
          draftRevision: 1,
          draft: [{ questionId: "q1", selectedAnswer: 1 }],
          answers: [],
          score: 0,
          startedAt: new Date(Date.now() - 2 * 60 * 1000),
        },
      ],
    });

    // Client sends all 3 correct answers after expiry — must be ignored in favor of saved draft
    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
      { token: studentToken, body: { attemptNumber: 1, answers: { q1: 1, q2: 1, q3: 2 } } }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      score: number;
      totalPoints: number;
      percentage: number;
      bestScore: number;
      attemptNumber: number;
      answers: Array<{ questionId: string; isCorrect: boolean }>;
      questions: Array<{ id: string; correctAnswer: number }>;
    }>(response);

    expect(status).toBe(200);
    expect(data.score).toBe(20);
    expect(data.totalPoints).toBe(60);
    expect(data.percentage).toBe(33);
    expect(data.bestScore).toBe(20);
    expect(data.attemptNumber).toBe(1);
    expect(data.answers).toHaveLength(3);
    expect(data.questions).toHaveLength(3);

    // Late retry returns the exact same result
    const retryRes = await POST(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
        { token: studentToken, body: { attemptNumber: 1, answers: { q1: 1, q2: 1, q3: 2 } } }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const retry = await parseResponse<{ score: number; bestScore: number }>(retryRes);
    expect(retry.status).toBe(200);
    expect(retry.data.score).toBe(20);
    expect(retry.data.bestScore).toBe(20);
  });

  it("returns score, totalPoints, percentage, bestScore after grading", async () => {
    const { studentToken, course, assignment } = await setupQuiz();

    // q1: correct=1, q2: correct=1, q3: correct=2
    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
      { token: studentToken, body: { answers: { q1: 1, q2: 0, q3: 2 } } }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      score: number;
      totalPoints: number;
      percentage: number;
      bestScore: number;
      attemptNumber: number;
    }>(response);

    expect(status).toBe(200);
    expect(data.score).toBe(20); // q1 correct (10) + q3 correct (10)
    expect(data.totalPoints).toBe(30);
    expect(data.percentage).toBe(67);
    expect(data.bestScore).toBe(20);
    expect(data.attemptNumber).toBe(1);
  });

  it("includes detailed answers when showCorrectAnswers is enabled", async () => {
    const { studentToken, course, assignment } = await setupQuiz();

    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
      { token: studentToken, body: { answers: { q1: 1, q2: 1, q3: 2 } } }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      answers: Array<{ questionId: string; isCorrect: boolean }>;
      questions: Array<{ id: string; correctAnswer: number }>;
    }>(response);

    expect(status).toBe(200);
    expect(data.answers).toBeDefined();
    expect(data.questions).toBeDefined();
    expect(data.answers).toHaveLength(3);
    expect(data.questions).toHaveLength(3);
  });

  it("omits detailed answers when showCorrectAnswers is disabled", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id, {
      quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
    });

    // Start attempt
    const startReq = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
      { token: studentToken }
    );
    await START(startReq, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });

    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
      { token: studentToken, body: { answers: { q1: 1, q2: 1, q3: 2 } } }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      score: number;
      answers?: unknown;
      questions?: unknown;
    }>(response);

    expect(status).toBe(200);
    expect(data.score).toBeDefined();
    expect(data.answers).toBeUndefined();
    expect(data.questions).toBeUndefined();
  });

  it("updates submission status to graded with bestScore as grade", async () => {
    const { student, studentToken, course, assignment } = await setupQuiz();

    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
      { token: studentToken, body: { answers: { q1: 1, q2: 1, q3: 2 } } }
    );
    await POST(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });

    const submission = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(submission!.status).toBe("graded");
    expect(submission!.grade).toBe(30);
    expect(submission!.bestScore).toBe(30);
  });

  it("returns 404 when submitting an unpublished quiz as a non-editor", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id, {
      isPublished: false,
    });

    await Submission.create({
      assignment: assignment._id,
      student: student._id,
      status: "draft",
      quizAttempts: [
        {
          attemptNumber: 1,
          answers: [],
          score: 0,
          startedAt: new Date(),
        },
      ],
    });

    const res = await POST(
      buildRequest("POST", `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`, {
        token: studentToken,
        body: { answers: { q1: 1 } },
      }),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect((await parseResponse(res)).status).toBe(404);
  });

  it("returns 404 when submitting a quiz belonging to another course", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course: courseA } = await createTestCourse(teacher._id, { isPublished: true });
    const { course: courseB } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(courseA._id, student._id);
    const { assignment: quizB } = await createTestQuizAssignment(courseB._id, {
      isPublished: true,
    });

    const res = await POST(
      buildRequest("POST", `/api/courses/${courseA._id}/assignments/${quizB._id}/quiz/submit`, {
        token: studentToken,
        body: { answers: { q1: 1 } },
      }),
      {
        params: Promise.resolve({
          id: courseA._id.toString(),
          assignmentId: quizB._id.toString(),
        }),
      }
    );
    expect((await parseResponse(res)).status).toBe(404);
  });

  it("returns answers and questions to an enrolled course editor even when showCorrectAnswers is false", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: admin, token: adminToken } = await createTestUser({ role: "admin" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, admin._id);
    const { assignment } = await createTestQuizAssignment(course._id, {
      quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
    });

    await START(
      buildRequest("POST", `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`, {
        token: adminToken,
      }),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );

    const res = await POST(
      buildRequest("POST", `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`, {
        token: adminToken,
        body: { answers: { q1: 1, q2: 1, q3: 2 } },
      }),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const { status, data } = await parseResponse<{
      answers?: Array<{ isCorrect: boolean }>;
      questions?: Array<{ correctAnswer: number }>;
    }>(res);

    expect(status).toBe(200);
    expect(data.answers).toHaveLength(3);
    expect(data.questions).toHaveLength(3);
  });

  it("finalizes expired draft on assignment detail and submission detail without leaking answers, then late submit returns the same result", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id, {
      points: 100,
      quizSettings: { timeLimit: 1, shuffleQuestions: false, showCorrectAnswers: false },
    });

    // 2 of 3 questions saved in draft -> 66.67 of 100
    const createdSub = await Submission.create({
      assignment: assignment._id,
      student: student._id,
      status: "draft",
      quizAttempts: [
        {
          attemptNumber: 1,
          draftRevision: 2,
          draft: [
            { questionId: "q1", selectedAnswer: 1 },
            { questionId: "q3", selectedAnswer: 2 },
          ],
          answers: [],
          score: 0,
          startedAt: new Date(Date.now() - 120_000),
        },
      ],
    });

    // Detail view GET /assignments/[assignmentId] finalizes expired attempt and strips answer keys/results
    const detailRes = await GET_ASSIGNMENT(
      buildRequest("GET", `/api/courses/${course._id}/assignments/${assignment._id}`, {
        token: studentToken,
      }),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const detail = await parseResponse<{
      assignment: { questions: Array<Record<string, unknown>> };
      submission: { grade: number; status: string; quizAttempts: Array<Record<string, unknown>> };
    }>(detailRes);
    expect(detail.status).toBe(200);
    expect(detail.data.submission.status).toBe("graded");
    expect(detail.data.submission.grade).toBe(66.67);
    expect(detail.data.submission.quizAttempts[0]).not.toHaveProperty("answers");
    expect(detail.data.submission.quizAttempts[0]).not.toHaveProperty("draft");
    expect(detail.data.assignment.questions[0]).not.toHaveProperty("correctAnswer");

    // Submission detail GET /submissions/[submissionId] also returns scaled grade without leaking answers
    const subDetailRes = await GET_SUBMISSION(
      buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions/${createdSub._id}`,
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
          submissionId: createdSub._id.toString(),
        }),
      }
    );
    const subDetail = await parseResponse<{
      submission: { grade: number; quizAttempts: Array<Record<string, unknown>> };
    }>(subDetailRes);
    expect(subDetail.status).toBe(200);
    expect(subDetail.data.submission.grade).toBe(66.67);
    expect(subDetail.data.submission.quizAttempts[0]).not.toHaveProperty("answers");
    expect(subDetail.data.submission.quizAttempts[0]).not.toHaveProperty("draft");

    // Late submit returns that exact same scaled result without exposing answers
    const lateSubmitRes = await POST(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
        { token: studentToken, body: { attemptNumber: 1, answers: { q1: 1, q2: 1, q3: 2 } } }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const late = await parseResponse<{
      score: number;
      totalPoints: number;
      percentage: number;
      bestScore: number;
      attemptNumber: number;
      answers?: unknown;
      questions?: unknown;
    }>(lateSubmitRes);
    expect(late.status).toBe(200);
    expect(late.data).toEqual({
      score: 66.67,
      totalPoints: 100,
      percentage: 67,
      bestScore: 66.67,
      attemptNumber: 1,
    });
  });

  it("never overwrites an instructor manual grade when submitting or finalizing a quiz", async () => {
    const { teacher, student, studentToken, course, assignment } = await setupQuiz();

    const sub = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    const manualGradedAt = new Date("2026-03-01T00:00:00Z");
    sub!.grade = 25;
    sub!.gradedBy = teacher._id;
    sub!.gradedAt = manualGradedAt;
    await sub!.save();

    const res = await POST(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
        { token: studentToken, body: { attemptNumber: 1, answers: { q1: 1, q2: 1, q3: 2 } } }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect((await parseResponse(res)).status).toBe(200);

    const after = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(after!.grade).toBe(25);
    expect(after!.gradedBy!.toString()).toBe(teacher._id.toString());
    expect(after!.gradedAt!.getTime()).toBe(manualGradedAt.getTime());
    expect(after!.bestScore).toBe(30);
  });

  it("handles concurrent submit+submit, save+submit, and submit+manual-grade without losing data", async () => {
    const { teacher, student, studentToken, course, assignment } = await setupQuiz();
    const params = Promise.resolve({
      id: course._id.toString(),
      assignmentId: assignment._id.toString(),
    });

    // Concurrent save + two submits on attempt 1
    const [saveRes, submitA, submitB] = await Promise.all([
      SAVE(
        buildRequest(
          "POST",
          `/api/courses/${course._id}/assignments/${assignment._id}/quiz/save`,
          {
            token: studentToken,
            body: { attemptNumber: 1, draftRevision: 1, answers: { q1: 1 } },
          }
        ),
        { params }
      ).then((r) => parseResponse(r)),
      POST(
        buildRequest(
          "POST",
          `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
          {
            token: studentToken,
            body: { attemptNumber: 1, answers: { q1: 1, q2: 1, q3: 2 } },
          }
        ),
        { params }
      ).then((r) => parseResponse<{ score: number; attemptNumber: number }>(r)),
      POST(
        buildRequest(
          "POST",
          `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
          {
            token: studentToken,
            body: { attemptNumber: 1, answers: { q1: 1, q2: 1, q3: 2 } },
          }
        ),
        { params }
      ).then((r) => parseResponse<{ score: number; attemptNumber: number }>(r)),
    ]);

    expect([200, 409]).toContain(saveRes.status);
    expect(submitA.status).toBe(200);
    expect(submitB.status).toBe(200);
    expect(submitA.data.score).toBe(30);
    expect(submitB.data.score).toBe(30);

    // Now start attempt 2 and race submit against an instructor manual grade
    await START(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
        { token: studentToken }
      ),
      { params }
    );

    const teacherSub = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    teacherSub!.grade = 18;
    teacherSub!.gradedBy = teacher._id;
    teacherSub!.gradedAt = new Date();

    const [manualResult, submit2Res] = await Promise.all([
      teacherSub!.save().then(
        () => "saved",
        (e: Error) => e.name
      ),
      POST(
        buildRequest(
          "POST",
          `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
          {
            token: studentToken,
            body: { attemptNumber: 2, answers: { q1: 0, q2: 0, q3: 0 } },
          }
        ),
        { params }
      ).then((r) => parseResponse(r)),
    ]);

    // Either manual save won first and submit2 retried preserving grade=18,
    // or submit2 won first and manual save got VersionError (never silent overwrite)
    expect(["saved", "VersionError"]).toContain(manualResult);
    expect(submit2Res.status).toBe(200);
    const finalSub = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(finalSub!.quizAttempts![1].completedAt).toBeTruthy();
    if (manualResult === "saved") {
      expect(finalSub!.grade).toBe(18);
      expect(finalSub!.gradedBy!.toString()).toBe(teacher._id.toString());
    }
  });

  it("returns an earlier attempt's result after a newer attempt has started", async () => {
    const { studentToken, course, assignment } = await setupQuiz();
    const params = Promise.resolve({
      id: course._id.toString(),
      assignmentId: assignment._id.toString(),
    });
    const base = `/api/courses/${course._id}/assignments/${assignment._id}/quiz`;
    const submit = (attemptNumber: number, q1: number) =>
      POST(
        buildRequest("POST", `${base}/submit`, {
          token: studentToken,
          body: { attemptNumber, answers: { q1 } },
        }),
        { params }
      ).then((r) => parseResponse<{ score: number; attemptNumber: number }>(r));

    await submit(1, 1);
    await START(buildRequest("POST", `${base}/start`, { token: studentToken }), {
      params,
    });

    const repeat = await submit(1, 0);
    expect(repeat.status).toBe(200);
    expect(repeat.data).toMatchObject({ attemptNumber: 1, score: 10 });
    expect((await submit(7, 1)).status).toBe(409);
  });

  it("keeps a deleted instructor's manual grade on the submission detail and list views", async () => {
    const { teacher, student, studentToken, course, assignment } = await setupQuiz();
    const { token: adminToken } = await createTestUser({ role: "admin" });
    // Manual grade equal to the raw best score, plus an expired attempt
    const sub = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    sub!.grade = 10;
    sub!.bestScore = 10;
    sub!.gradedBy = teacher._id;
    await sub!.save();
    await Assignment.updateOne(
      { _id: assignment._id },
      { points: 100, "quizSettings.timeLimit": 1 }
    );
    await Submission.updateOne(
      { _id: sub!._id },
      { "quizAttempts.0.startedAt": new Date(Date.now() - 120_000) }
    );
    await User.updateOne({ _id: teacher._id }, { deletedAt: new Date() });

    const detail = await parseResponse<{ submission: { grade: number } }>(
      await GET_SUBMISSION(
        buildRequest("GET", "/api/submission", { token: studentToken }),
        {
          params: Promise.resolve({
            id: course._id.toString(),
            assignmentId: assignment._id.toString(),
            submissionId: sub!._id.toString(),
          }),
        }
      )
    );
    expect(detail.status).toBe(200);
    expect(detail.data.submission.grade).toBe(10);
    expect((await Submission.findById(sub!._id))!.grade).toBe(10);

    const list = await parseResponse<{ submissions: Array<{ grade: number }> }>(
      await GET_SUBMISSIONS(
        buildRequest("GET", "/api/submissions", { token: adminToken }),
        {
          params: Promise.resolve({
            id: course._id.toString(),
            assignmentId: assignment._id.toString(),
          }),
        }
      )
    );
    expect(list.data.submissions[0].grade).toBe(10);
  });

  it("scales a legacy grade on the instructor submissions list", async () => {
    const { teacher, student, course, assignment } = await setupQuiz();
    const { token: adminToken } = await createTestUser({ role: "admin" });
    expect(teacher).toBeDefined();
    await Assignment.updateOne({ _id: assignment._id }, { points: 60 });
    await Submission.updateOne(
      { assignment: assignment._id, student: student._id },
      { status: "graded", grade: 10, bestScore: 10 }
    );

    const list = await parseResponse<{ submissions: Array<{ grade: number }> }>(
      await GET_SUBMISSIONS(
        buildRequest("GET", "/api/submissions", { token: adminToken }),
        {
          params: Promise.resolve({
            id: course._id.toString(),
            assignmentId: assignment._id.toString(),
          }),
        }
      )
    );
    expect(list.status).toBe(200);
    expect(list.data.submissions[0].grade).toBe(20);
  });
});
