import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestEnrollment,
  createTestQuizAssignment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { GET } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/route";
import { POST as START } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/start/route";
import { POST as SUBMIT } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/submit/route";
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

describe("GET /api/courses/[id]/assignments/[assignmentId]/quiz", () => {
  it("returns quiz info and attempts for enrolled student", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id);

    const request = buildRequest(
      "GET",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz`,
      { token: studentToken }
    );
    const response = await GET(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      quiz: { title: string; questionCount: number; timeLimit: number };
      attempts: unknown[];
      bestScore: number | null;
      hasActiveAttempt: boolean;
    }>(response);

    expect(status).toBe(200);
    expect(data.quiz.title).toBe("Test Quiz");
    expect(data.quiz.questionCount).toBe(3);
    expect(data.attempts).toHaveLength(0);
    expect(data.bestScore).toBeNull();
    expect(data.hasActiveAttempt).toBe(false);
  });

  it("returns full assignment details for instructor", async () => {
    const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    const { assignment } = await createTestQuizAssignment(course._id);

    const request = buildRequest(
      "GET",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz`,
      { token: teacherToken }
    );
    const response = await GET(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      assignment: { title: string };
      isInstructor: boolean;
    }>(response);

    expect(status).toBe(200);
    expect(data.isInstructor).toBe(true);
    expect(data.assignment).toBeDefined();
  });

  it("returns full assignment details for admin", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { token: adminToken } = await createTestUser({ role: "admin" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    const { assignment } = await createTestQuizAssignment(course._id);

    const request = buildRequest(
      "GET",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz`,
      { token: adminToken }
    );
    const response = await GET(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      isInstructor: boolean;
    }>(response);

    expect(status).toBe(200);
    expect(data.isInstructor).toBe(true);
  });

  it("returns 403 for non-enrolled outsider on published course", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { token: outsiderToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    const { assignment } = await createTestQuizAssignment(course._id);

    const request = buildRequest(
      "GET",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz`,
      { token: outsiderToken }
    );
    const response = await GET(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status } = await parseResponse(response);
    expect(status).toBe(403);
  });

  it("detects active attempt", async () => {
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

    // Check status
    const request = buildRequest(
      "GET",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz`,
      { token: studentToken }
    );
    const response = await GET(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      hasActiveAttempt: boolean;
      attempts: Array<{ attemptNumber: number }>;
    }>(response);

    expect(status).toBe(200);
    expect(data.hasActiveAttempt).toBe(true);
    expect(data.attempts).toHaveLength(1);
  });

  it("shows completed attempts after submission", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id);

    // Start and submit an attempt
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

    const submitReq = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`,
      { token: studentToken, body: { answers: { q1: 1, q2: 1, q3: 2 } } }
    );
    await SUBMIT(submitReq, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });

    // Check status
    const request = buildRequest(
      "GET",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz`,
      { token: studentToken }
    );
    const response = await GET(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      hasActiveAttempt: boolean;
      bestScore: number;
      attempts: Array<{ attemptNumber: number; completedAt: string }>;
    }>(response);

    expect(status).toBe(200);
    expect(data.hasActiveAttempt).toBe(false);
    expect(data.bestScore).toBe(30);
    expect(data.attempts).toHaveLength(1);
    expect(data.attempts[0].completedAt).toBeTruthy();
  });

  it("returns 404 for unpublished quiz for non-editors and 200 with full details for editors", async () => {
    const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
    const { user: owner, token: ownerToken } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, {
      isPublished: true,
      owner: owner._id,
    });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id, {
      isPublished: false,
      quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
    });

    const studentRes = await GET(
      buildRequest("GET", `/api/courses/${course._id}/assignments/${assignment._id}/quiz`, {
        token: studentToken,
      }),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect((await parseResponse(studentRes)).status).toBe(404);

    for (const token of [teacherToken, ownerToken]) {
      const editorRes = await GET(
        buildRequest("GET", `/api/courses/${course._id}/assignments/${assignment._id}/quiz`, {
          token,
        }),
        {
          params: Promise.resolve({
            id: course._id.toString(),
            assignmentId: assignment._id.toString(),
          }),
        }
      );
      const editorData = await parseResponse<{
        isInstructor: boolean;
        assignment: { questions: Array<{ correctAnswer: number; explanation: string }> };
      }>(editorRes);
      expect(editorData.status).toBe(200);
      expect(editorData.data.isInstructor).toBe(true);
      expect(editorData.data.assignment.questions[0].correctAnswer).toBe(1);
      expect(editorData.data.assignment.questions[0].explanation).toBeTruthy();
    }
  });

  it("does not leak per-question results or answers in quiz status when showCorrectAnswers is false", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id, {
      quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
    });

    await START(
      buildRequest("POST", `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`, {
        token: studentToken,
      }),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    await SUBMIT(
      buildRequest("POST", `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`, {
        token: studentToken,
        body: { answers: { q1: 1, q2: 0, q3: 2 } },
      }),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );

    const statusRes = await GET(
      buildRequest("GET", `/api/courses/${course._id}/assignments/${assignment._id}/quiz`, {
        token: studentToken,
      }),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const { status, data } = await parseResponse<{
      attempts: Array<Record<string, unknown>>;
      quiz: Record<string, unknown>;
    }>(statusRes);

    expect(status).toBe(200);
    expect(data.quiz).not.toHaveProperty("questions");
    expect(data.attempts).toHaveLength(1);
    expect(data.attempts[0]).not.toHaveProperty("answers");
    expect(JSON.stringify(data)).not.toContain("isCorrect");
    expect(JSON.stringify(data)).not.toContain("pointsEarned");
    expect(JSON.stringify(data)).not.toContain("correctAnswer");
    expect(JSON.stringify(data)).not.toContain("explanation");
  });

  it("returns 404 when quiz belongs to another course", async () => {
    const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
    const { course: courseA } = await createTestCourse(teacher._id, { isPublished: true });
    const { course: courseB } = await createTestCourse(teacher._id, { isPublished: true });
    const { assignment: quizB } = await createTestQuizAssignment(courseB._id, {
      isPublished: true,
    });

    const res = await GET(
      buildRequest("GET", `/api/courses/${courseA._id}/assignments/${quizB._id}/quiz`, {
        token: teacherToken,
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

  it("finalizes an expired timed attempt from saved draft on GET /quiz and returns scaled scores without leaking drafts", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id, {
      points: 100,
      quizSettings: { timeLimit: 1, shuffleQuestions: false, showCorrectAnswers: false },
    });

    // 1 of 3 questions (10/30 raw) -> 33.33 of 100 scaled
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
          startedAt: new Date(Date.now() - 120_000),
        },
      ],
    });

    const res = await GET(
      buildRequest("GET", `/api/courses/${course._id}/assignments/${assignment._id}/quiz`, {
        token: studentToken,
      }),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const { status, data } = await parseResponse<{
      attempts: Array<{ attemptNumber: number; score: number; completedAt?: string }>;
      bestScore: number | null;
      hasActiveAttempt: boolean;
    }>(res);

    expect(status).toBe(200);
    expect(data.hasActiveAttempt).toBe(false);
    expect(data.bestScore).toBe(33.33);
    expect(data.attempts).toHaveLength(1);
    expect(data.attempts[0].score).toBe(33.33);
    expect(data.attempts[0].completedAt).toBeTruthy();
    expect(JSON.stringify(data)).not.toContain("draft");
    expect(JSON.stringify(data)).not.toContain("isCorrect");
  });

  it("returns bestScore 0 (not null) when completed attempts scored 0", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id, { points: 50 });

    const params = Promise.resolve({
      id: course._id.toString(),
      assignmentId: assignment._id.toString(),
    });
    await START(
      buildRequest("POST", `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`, {
        token: studentToken,
      }),
      { params }
    );
    await SUBMIT(
      buildRequest("POST", `/api/courses/${course._id}/assignments/${assignment._id}/quiz/submit`, {
        token: studentToken,
        body: { attemptNumber: 1, answers: { q1: 0, q2: 0, q3: 0 } },
      }),
      { params }
    );

    const statusRes = await GET(
      buildRequest("GET", `/api/courses/${course._id}/assignments/${assignment._id}/quiz`, {
        token: studentToken,
      }),
      { params }
    );
    const { status, data } = await parseResponse<{ bestScore: number | null }>(statusRes);
    expect(status).toBe(200);
    expect(data.bestScore).toBe(0);
  });
});
