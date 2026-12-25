import type { NextRequest } from "next/server";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestEnrollment,
  createTestQuizAssignment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { GET as LIST, POST as CREATE } from "@/app/api/courses/[id]/assignments/route";
import { GET as DETAIL, PATCH } from "@/app/api/courses/[id]/assignments/[assignmentId]/route";
import { GET as STATUS } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/route";
import { POST as START } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/start/route";
import { POST as SAVE } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/save/route";
import { POST as SUBMIT } from "@/app/api/courses/[id]/assignments/[assignmentId]/quiz/submit/route";
import { POST as SUBMIT_WORK } from "@/app/api/courses/[id]/assignments/[assignmentId]/submissions/route";
import { GET as SUBMISSION } from "@/app/api/courses/[id]/assignments/[assignmentId]/submissions/[submissionId]/route";
import { GET as FILES } from "@/app/api/courses/[id]/assignments/[assignmentId]/files/route";
import { GET as GRADES } from "@/app/api/courses/[id]/grades/route";
import { GET as GRADEBOOK } from "@/app/api/courses/[id]/gradebook/route";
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

type Handler = (
  request: NextRequest,
  context: { params: Promise<never> }
) => Promise<Response>;

const question = {
  id: "q1",
  question: "2 + 2?",
  options: ["3", "4"],
  correctAnswer: 1,
  points: 1,
  explanation: "Sum",
};

async function setup() {
  const teacher = await createTestUser();
  const student = await createTestUser();
  const { course } = await createTestCourse(teacher.user._id, { isPublished: true });
  await createTestEnrollment(course._id, student.user._id);
  // Stored as published with no questions, as older generated courses are
  const { assignment } = await createTestQuizAssignment(course._id, { questions: [] });
  const id = course._id.toString();
  const assignmentId = assignment._id.toString();

  const call = async (
    handler: unknown,
    token: string,
    method = "GET",
    body?: Record<string, unknown>,
    extra: Record<string, string> = {}
  ) =>
    parseResponse<Record<string, never>>(
      await (handler as Handler)(
        buildRequest(method, `/api/courses/${id}`, { token, body }),
        { params: Promise.resolve({ id, assignmentId, ...extra } as never) }
      )
    );

  return { teacher, student, id, assignmentId, call };
}

describe("a quiz with no questions", () => {
  it("is hidden from learners wherever assignments are read or started", async () => {
    const { student, assignmentId, call } = await setup();
    const submission = await Submission.create({
      assignment: assignmentId,
      student: student.user._id,
      status: "draft",
    });
    const submissionId = submission._id.toString();

    const list = await call(LIST, student.token);
    expect(list.data.assignments).toEqual([]);
    expect(list.data.pagination).toMatchObject({ total: 0 });

    for (const handler of [DETAIL, STATUS, FILES]) {
      expect((await call(handler, student.token)).status).toBe(404);
    }
    expect(
      (await call(SUBMISSION, student.token, "GET", undefined, { submissionId })).status
    ).toBe(404);
    for (const handler of [START, SAVE, SUBMIT]) {
      const body = { attemptNumber: 1, draftRevision: 1, answers: {} };
      expect((await call(handler, student.token, "POST", body)).status).toBe(404);
    }
    expect(
      (await call(SUBMIT_WORK, student.token, "POST", { content: "x" })).status
    ).toBe(404);

    const grades = await call(GRADES, student.token);
    expect(grades.data.grades).toEqual([]);
    expect(grades.data.summary).toMatchObject({ totalAssignments: 0, totalPoints: 0 });
  });

  it("is left out of gradebook columns and totals", async () => {
    const { teacher, call } = await setup();

    const { data } = await call(GRADEBOOK, teacher.token);

    expect(data.assignments).toEqual([]);
    expect(data.summary).toMatchObject({ totalAssignments: 0, totalPossiblePoints: 0 });
  });

  it("stays visible to editors with its empty question list", async () => {
    const { teacher, call } = await setup();

    const list = await call(LIST, teacher.token);
    const detail = await call(DETAIL, teacher.token);
    const status = await call(STATUS, teacher.token);

    expect(list.data.assignments).toMatchObject([{ questions: [] }]);
    expect(detail.data.assignment).toMatchObject({ questions: [] });
    expect(status.data.assignment).toMatchObject({ questions: [] });
  });

  it("cannot be created as published", async () => {
    const { teacher, call } = await setup();
    const body = {
      title: "Quiz",
      description: "D",
      dueDate: new Date().toISOString(),
      points: 10,
      assignmentType: "quiz",
      isPublished: true,
    };

    const refused = await call(CREATE, teacher.token, "POST", body);
    expect(refused.status).toBe(400);
    expect(refused.data.error).toMatch(/at least one question/);
    const draft = await call(CREATE, teacher.token, "POST", { ...body, isPublished: false });
    expect(draft.status).toBe(201);
  });

  it("cannot be published by an update, but can once it has a question", async () => {
    const { teacher, assignmentId, call } = await setup();
    await Assignment.updateOne({ _id: assignmentId }, { isPublished: false });

    const refused = await call(PATCH, teacher.token, "PATCH", { isPublished: true });
    expect(refused.status).toBe(400);
    expect(refused.data.error).toMatch(/at least one question/);

    const published = await call(PATCH, teacher.token, "PATCH", {
      isPublished: true,
      questions: [question],
    });
    expect(published.status).toBe(200);
  });

  it("can still be edited while stored as published", async () => {
    const { teacher, call } = await setup();

    const { status } = await call(PATCH, teacher.token, "PATCH", { title: "New" });

    expect(status).toBe(200);
  });

  it("goes back to draft when its last question is removed, keeping attempts and grades", async () => {
    const { teacher, student, assignmentId, call } = await setup();
    await Assignment.updateOne({ _id: assignmentId }, { questions: [question] });
    await call(START, student.token, "POST");
    await call(SUBMIT, student.token, "POST", { answers: { q1: 1 } });
    await call(START, student.token, "POST");
    const before = await Submission.findOne({ assignment: assignmentId }).lean();

    const { status, data } = await call(PATCH, teacher.token, "PATCH", { questions: [] });

    expect(status).toBe(200);
    expect(data.assignment).toMatchObject({ isPublished: false });
    expect((await call(DETAIL, student.token)).status).toBe(404);
    expect(await Submission.findOne({ assignment: assignmentId }).lean()).toEqual(before);
  });

  it("does not grade an expired attempt left on it", async () => {
    const { teacher, student, assignmentId, call } = await setup();
    const submission = await Submission.create({
      assignment: assignmentId,
      student: student.user._id,
      status: "draft",
      quizAttempts: [
        { attemptNumber: 1, answers: [], score: 0, startedAt: new Date(Date.now() - 3600_000) },
      ],
    });

    const { status } = await call(SUBMISSION, teacher.token, "GET", undefined, {
      submissionId: submission._id.toString(),
    });

    expect(status).toBe(200);
    const stored = await Submission.findById(submission._id);
    expect(stored!.status).toBe("draft");
    expect(stored!.grade).toBeUndefined();
    expect(stored!.quizAttempts![0].completedAt).toBeUndefined();
  });
});
