import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestEnrollment,
  createTestQuizAssignment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { POST } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/start/route";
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

describe("POST /api/courses/[id]/assignments/[assignmentId]/quiz/start", () => {
  it("returns 401 for unauthenticated user", async () => {
    const request = buildRequest(
      "POST",
      "/api/courses/000000000000000000000001/assignments/000000000000000000000002/quiz/start"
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

  it("returns 400 for invalid course ObjectId", async () => {
    const { token } = await createTestUser();
    const request = buildRequest(
      "POST",
      "/api/courses/not-valid/assignments/000000000000000000000002/quiz/start",
      { token }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: "not-valid",
        assignmentId: "000000000000000000000002",
      }),
    });
    const { status } = await parseResponse(response);
    expect(status).toBe(400);
  });

  it("returns 400 for invalid assignment ObjectId", async () => {
    const { token } = await createTestUser();
    const request = buildRequest(
      "POST",
      "/api/courses/000000000000000000000001/assignments/not-valid/quiz/start",
      { token }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: "000000000000000000000001",
        assignmentId: "not-valid",
      }),
    });
    const { status } = await parseResponse(response);
    expect(status).toBe(400);
  });

  it("returns 404 for non-existent course", async () => {
    const { token } = await createTestUser();
    const fakeId = "000000000000000000000099";
    const request = buildRequest(
      "POST",
      `/api/courses/${fakeId}/assignments/000000000000000000000002/quiz/start`,
      { token }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: fakeId,
        assignmentId: "000000000000000000000002",
      }),
    });
    const { status } = await parseResponse(response);
    expect(status).toBe(404);
  });

  it("returns 403 for non-enrolled student", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    const { assignment } = await createTestQuizAssignment(course._id);

    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
      { token: studentToken }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status } = await parseResponse(response);
    expect(status).toBe(403);
  });

  it("returns 404 for non-existent quiz assignment", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);

    const fakeAssignmentId = "000000000000000000000099";
    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${fakeAssignmentId}/quiz/start`,
      { token: studentToken }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: fakeAssignmentId,
      }),
    });
    const { status } = await parseResponse(response);
    expect(status).toBe(404);
  });

  it("returns 404 for unpublished quiz for non-editors", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id, {
      isPublished: false,
    });

    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
      { token: studentToken }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status } = await parseResponse(response);
    expect(status).toBe(404);
  });

  it("returns 404 when quiz belongs to another course", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course: courseA } = await createTestCourse(teacher._id, { isPublished: true });
    const { course: courseB } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(courseA._id, student._id);
    const { assignment: quizB } = await createTestQuizAssignment(courseB._id, {
      isPublished: true,
    });

    const response = await POST(
      buildRequest(
        "POST",
        `/api/courses/${courseA._id}/assignments/${quizB._id}/quiz/start`,
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: courseA._id.toString(),
          assignmentId: quizB._id.toString(),
        }),
      }
    );
    expect((await parseResponse(response)).status).toBe(404);
  });

  it("returns questions without correctAnswer for enrolled student", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id);

    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
      { token: studentToken }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      attempt: { attemptNumber: number; startedAt: string; remainingTime: number | null };
      questions: Array<{ id: string; question: string; options: string[]; points: number; correctAnswer?: number }>;
      totalPoints: number;
    }>(response);

    expect(status).toBe(200);
    expect(data.attempt.attemptNumber).toBe(1);
    expect(data.questions).toHaveLength(3);
    expect(data.questions[0]).not.toHaveProperty("correctAnswer");
    expect(data.questions[0]).not.toHaveProperty("explanation");
    expect(data.totalPoints).toBe(30);
  });

  it("creates a Submission document on first attempt", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id);

    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
      { token: studentToken }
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
    expect(submission).not.toBeNull();
    expect(submission!.quizAttempts).toHaveLength(1);
  });

  it("resumes existing incomplete attempt instead of creating new", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id);

    // Start first attempt
    const req1 = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
      { token: studentToken }
    );
    await POST(req1, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });

    // Start again without submitting - should resume
    const req2 = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
      { token: studentToken }
    );
    const response = await POST(req2, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      attempt: { attemptNumber: number };
    }>(response);

    expect(status).toBe(200);
    expect(data.attempt.attemptNumber).toBe(1);

    // Should still only have 1 attempt
    const submission = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(submission!.quizAttempts).toHaveLength(1);
  });

  it("auto-closes expired attempt by grading saved draft (not zeroing) and starts fresh", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id, {
      points: 90,
      quizSettings: { timeLimit: 1, shuffleQuestions: false, showCorrectAnswers: true },
    });

    // Create an expired attempt with 2 of 3 questions answered correctly in draft (20/30 raw -> 60/90 scaled)
    await Submission.create({
      assignment: assignment._id,
      student: student._id,
      status: "draft",
      quizAttempts: [
        {
          attemptNumber: 1,
          draftRevision: 2,
          draft: [
            { questionId: "q1", selectedAnswer: 1 },
            { questionId: "q2", selectedAnswer: 1 },
          ],
          answers: [],
          score: 0,
          startedAt: new Date(Date.now() - 2 * 60 * 1000),
        },
      ],
    });

    const request = buildRequest(
      "POST",
      `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
      { token: studentToken }
    );
    const response = await POST(request, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status, data } = await parseResponse<{
      attempt: { attemptNumber: number; draftRevision: number };
      answers: Record<string, number>;
    }>(response);

    expect(status).toBe(200);
    expect(data.attempt.attemptNumber).toBe(2);
    expect(data.attempt.draftRevision).toBe(0);
    expect(data.answers).toEqual({});

    // Verify expired attempt was graded from saved draft and scaled to assignment.points
    const submission = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(submission!.quizAttempts).toHaveLength(2);
    expect(submission!.quizAttempts![0].completedAt).toBeTruthy();
    expect(submission!.quizAttempts![0].score).toBe(20);
    expect(submission!.quizAttempts![0].draft).toBeUndefined();
    expect(submission!.bestScore).toBe(20);
    expect(submission!.grade).toBe(60);
    expect(submission!.gradeScaled).toBe(true);
    expect(submission!.status).toBe("graded");
  });

  it("rejects non-enrolled course owner from taking the quiz as a student", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: owner, token: ownerToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, {
      isPublished: true,
      owner: owner._id,
    });
    const { assignment } = await createTestQuizAssignment(course._id);

    const res = await POST(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
        { token: ownerToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect((await parseResponse(res)).status).toBe(403);
  });

  it("handles concurrent start requests without creating duplicate attempts or failing", async () => {
    await Submission.init();
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestQuizAssignment(course._id);
    const params = Promise.resolve({
      id: course._id.toString(),
      assignmentId: assignment._id.toString(),
    });

    // Concurrent first start (no prior Submission doc)
    const firstResults = await Promise.all(
      [0, 1, 2].map(() =>
        POST(
          buildRequest(
            "POST",
            `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
            { token: studentToken }
          ),
          { params }
        ).then((r) => parseResponse<{ attempt: { attemptNumber: number } }>(r))
      )
    );

    for (const r of firstResults) {
      expect(r.status).toBe(200);
      expect(r.data.attempt.attemptNumber).toBe(1);
    }

    const afterFirst = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(afterFirst!.quizAttempts).toHaveLength(1);

    // Mark attempt 1 completed, then fire concurrent start for attempt 2
    afterFirst!.quizAttempts![0].completedAt = new Date();
    await afterFirst!.save();

    const secondResults = await Promise.all(
      [0, 1, 2].map(() =>
        POST(
          buildRequest(
            "POST",
            `/api/courses/${course._id}/assignments/${assignment._id}/quiz/start`,
            { token: studentToken }
          ),
          { params }
        ).then((r) => parseResponse<{ attempt: { attemptNumber: number } }>(r))
      )
    );

    for (const r of secondResults) {
      expect(r.status).toBe(200);
      expect(r.data.attempt.attemptNumber).toBe(2);
    }

    const afterSecond = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(afterSecond!.quizAttempts).toHaveLength(2);
  });
});
