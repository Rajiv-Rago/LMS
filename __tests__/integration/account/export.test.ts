import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestAssignment,
  createTestQuizAssignment,
  createTestEnrollment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { GET } from "@/app/api/users/me/export/route";
import Submission from "@/lib/models/Submission";
import Assignment from "@/lib/models/Assignment";

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

describe("GET /api/users/me/export", () => {
  it("returns 401 when unauthenticated", async () => {
    const res = await GET(buildRequest("GET", "/api/users/me/export"));
    expect((await parseResponse(res)).status).toBe(401);
  });

  it("strips per-question quiz results when showCorrectAnswers is false while keeping export complete", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({
      role: "user",
      name: "Student Export",
    });
    const { course } = await createTestCourse(teacher._id, {
      title: "Export Course",
      isPublished: true,
    });
    await createTestEnrollment(course._id, student._id);

    const { assignment: hiddenQuiz } = await createTestQuizAssignment(course._id, {
      title: "Hidden Answers Quiz",
      quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
    });
    const { assignment: openQuiz } = await createTestQuizAssignment(course._id, {
      title: "Open Answers Quiz",
      quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: true },
    });
    const { assignment: standard } = await createTestAssignment(course._id, {
      title: "Essay 1",
      isPublished: true,
    });

    await Submission.create({
      assignment: hiddenQuiz._id,
      student: student._id,
      status: "graded",
      grade: 20,
      bestScore: 20,
      quizAttempts: [
        {
          attemptNumber: 1,
          score: 20,
          startedAt: new Date(Date.now() - 60000),
          completedAt: new Date(),
          answers: [
            { questionId: "q1", selectedAnswer: 1, isCorrect: true, pointsEarned: 10 },
            { questionId: "q2", selectedAnswer: 0, isCorrect: false, pointsEarned: 0 },
          ],
        },
      ],
    });
    await Submission.create({
      assignment: openQuiz._id,
      student: student._id,
      status: "graded",
      grade: 30,
      bestScore: 30,
      quizAttempts: [
        {
          attemptNumber: 1,
          score: 30,
          startedAt: new Date(Date.now() - 60000),
          completedAt: new Date(),
          answers: [
            { questionId: "q1", selectedAnswer: 1, isCorrect: true, pointsEarned: 10 },
          ],
        },
      ],
    });
    await Submission.create({
      assignment: standard._id,
      student: student._id,
      content: "My essay response",
      status: "submitted",
      submittedAt: new Date(),
    });

    const res = await GET(
      buildRequest("GET", "/api/users/me/export", { token: studentToken })
    );
    const { status, data } = await parseResponse<{
      exportedAt: string;
      profile: { name: string };
      enrollments: Array<{ title: string }>;
      ownedCourses: unknown[];
      chatSessions: unknown[];
      submissions: Array<{
        assignment: { _id: string; title: string } | null;
        content?: string;
        bestScore?: number;
        quizAttempts?: Array<Record<string, unknown>>;
      }>;
    }>(res);

    expect(status).toBe(200);
    expect(data.exportedAt).toBeTruthy();
    expect(data.profile.name).toBe("Student Export");
    expect(data.enrollments).toHaveLength(1);
    expect(data.enrollments[0].title).toBe("Export Course");
    expect(data.ownedCourses).toEqual([]);
    expect(data.chatSessions).toEqual([]);
    expect(data.submissions).toHaveLength(3);

    const hiddenSub = data.submissions.find(
      (s) => s.assignment?.title === "Hidden Answers Quiz"
    );
    expect(hiddenSub).toBeDefined();
    expect(hiddenSub!.bestScore).toBe(20);
    expect(hiddenSub!.quizAttempts).toHaveLength(1);
    expect(hiddenSub!.quizAttempts![0].score).toBe(20);
    expect(hiddenSub!.quizAttempts![0]).not.toHaveProperty("answers");
    expect(JSON.stringify(hiddenSub)).not.toContain("isCorrect");
    expect(JSON.stringify(hiddenSub)).not.toContain("pointsEarned");

    const openSub = data.submissions.find(
      (s) => s.assignment?.title === "Open Answers Quiz"
    );
    expect(openSub).toBeDefined();
    expect(openSub!.quizAttempts![0].answers).toHaveLength(1);

    const essaySub = data.submissions.find((s) => s.assignment?.title === "Essay 1");
    expect(essaySub?.content).toBe("My essay response");
  });

  it("still strips per-question results when the quiz assignment was soft-deleted", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    const { assignment: hiddenQuiz } = await createTestQuizAssignment(course._id, {
      quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
    });

    await Submission.create({
      assignment: hiddenQuiz._id,
      student: student._id,
      status: "graded",
      grade: 10,
      bestScore: 10,
      quizAttempts: [
        {
          attemptNumber: 1,
          score: 10,
          startedAt: new Date(Date.now() - 60000),
          completedAt: new Date(),
          answers: [
            { questionId: "q1", selectedAnswer: 1, isCorrect: true, pointsEarned: 10 },
          ],
        },
      ],
    });

    await Assignment.updateOne({ _id: hiddenQuiz._id }, { $set: { deletedAt: new Date() } });

    const res = await GET(
      buildRequest("GET", "/api/users/me/export", { token: studentToken })
    );
    const { status, data } = await parseResponse<{
      submissions: Array<{
        assignment: unknown;
        quizAttempts: Array<Record<string, unknown>>;
      }>;
    }>(res);

    expect(status).toBe(200);
    expect(data.submissions).toHaveLength(1);
    expect(data.submissions[0].assignment).toBeNull();
    expect(data.submissions[0].quizAttempts[0]).not.toHaveProperty("answers");
  });

  it("preserves full quiz attempt answers in export for course editors", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: owner, token: ownerToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, {
      isPublished: true,
      owner: owner._id,
    });
    const { assignment: hiddenQuiz } = await createTestQuizAssignment(course._id, {
      quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
    });

    await Submission.create({
      assignment: hiddenQuiz._id,
      student: owner._id,
      status: "graded",
      grade: 10,
      bestScore: 10,
      quizAttempts: [
        {
          attemptNumber: 1,
          score: 10,
          startedAt: new Date(Date.now() - 60000),
          completedAt: new Date(),
          answers: [
            { questionId: "q1", selectedAnswer: 1, isCorrect: true, pointsEarned: 10 },
          ],
        },
      ],
    });

    const res = await GET(
      buildRequest("GET", "/api/users/me/export", { token: ownerToken })
    );
    const { status, data } = await parseResponse<{
      submissions: Array<{
        quizAttempts: Array<{ answers: Array<{ isCorrect: boolean; pointsEarned: number }> }>;
      }>;
    }>(res);

    expect(status).toBe(200);
    expect(data.submissions[0].quizAttempts[0].answers[0].isCorrect).toBe(true);
    expect(data.submissions[0].quizAttempts[0].answers[0].pointsEarned).toBe(10);
  });

  it("strips draft answers and draftRevision from exported quiz attempts and scales legacy quiz grades", async () => {
    const { user: teacher } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);

    const { assignment: openQuiz } = await createTestQuizAssignment(course._id, {
      title: "Scaled Open Quiz",
      points: 100,
      quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: true },
    });

    // Legacy raw grade (10/30 -> 33.33 of 100) + an in-progress attempt with draft & draftRevision
    await Submission.create({
      assignment: openQuiz._id,
      student: student._id,
      status: "graded",
      grade: 10,
      bestScore: 10,
      quizAttempts: [
        {
          attemptNumber: 1,
          score: 10,
          startedAt: new Date(Date.now() - 120_000),
          completedAt: new Date(Date.now() - 60_000),
          answers: [{ questionId: "q1", selectedAnswer: 1, isCorrect: true, pointsEarned: 10 }],
        },
        {
          attemptNumber: 2,
          draftRevision: 3,
          draft: [{ questionId: "q2", selectedAnswer: 1 }],
          score: 0,
          startedAt: new Date(),
          answers: [],
        },
      ],
    });

    const res = await GET(
      buildRequest("GET", "/api/users/me/export", { token: studentToken })
    );
    const { status, data } = await parseResponse<{
      submissions: Array<{
        grade?: number;
        quizAttempts?: Array<Record<string, unknown>>;
      }>;
    }>(res);

    expect(status).toBe(200);
    expect(data.submissions).toHaveLength(1);
    expect(data.submissions[0].grade).toBe(33.33);
    expect(data.submissions[0].quizAttempts).toHaveLength(2);
    expect(data.submissions[0].quizAttempts![1]).not.toHaveProperty("draft");
    expect(data.submissions[0].quizAttempts![1]).not.toHaveProperty("draftRevision");
  });
});
