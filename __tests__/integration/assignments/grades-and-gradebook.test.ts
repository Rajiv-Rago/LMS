import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestAssignment,
  createTestQuizAssignment,
  createTestEnrollment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { GET as GET_GRADES } from "@/app/api/courses/[id]/grades/route";
import { GET as GET_GRADEBOOK } from "@/app/api/courses/[id]/gradebook/route";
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

describe("Grades and Gradebook access control", () => {
  describe("GET /api/courses/[id]/grades", () => {
    it("returns only published assignments for the requested course and omits quiz answer details", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course: courseA } = await createTestCourse(teacher._id, { isPublished: true });
      const { course: courseB } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestEnrollment(courseA._id, student._id);
      await createTestEnrollment(courseB._id, student._id);

      const { assignment: pubQuizA } = await createTestQuizAssignment(courseA._id, {
        title: "Published Quiz A",
        isPublished: true,
        quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
      });
      await createTestAssignment(courseA._id, {
        title: "Draft Assignment A",
        isPublished: false,
      });
      await createTestAssignment(courseB._id, {
        title: "Course B Assignment",
        isPublished: true,
      });

      await Submission.create({
        assignment: pubQuizA._id,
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
            ],
          },
        ],
      });

      const res = await GET_GRADES(
        buildRequest("GET", `/api/courses/${courseA._id}/grades`, { token: studentToken }),
        { params: Promise.resolve({ id: courseA._id.toString() }) }
      );
      const { status, data } = await parseResponse<{
        grades: Array<{ assignment: { title: string }; submission: { grade: number } | null }>;
      }>(res);

      expect(status).toBe(200);
      expect(data.grades).toHaveLength(1);
      expect(data.grades[0].assignment.title).toBe("Published Quiz A");
      expect(data.grades[0].submission?.grade).toBe(20);
      expect(JSON.stringify(data)).not.toContain("quizAttempts");
      expect(JSON.stringify(data)).not.toContain("isCorrect");
      expect(JSON.stringify(data)).not.toContain("correctAnswer");
      expect(JSON.stringify(data)).not.toContain("explanation");
    });
  });

  describe("GET /api/courses/[id]/gradebook", () => {
    it("allows instructor, owner, and admin, rejects students, and scopes to the requested course", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
      const { user: owner, token: ownerToken } = await createTestUser({ role: "user" });
      const { token: adminToken } = await createTestUser({ role: "admin" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course: courseA } = await createTestCourse(teacher._id, {
        isPublished: true,
        owner: owner._id,
      });
      const { course: courseB } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestEnrollment(courseA._id, student._id);
      await createTestEnrollment(courseB._id, student._id);

      const { assignment: assignA } = await createTestAssignment(courseA._id, {
        title: "Course A HW",
        isPublished: true,
      });
      await createTestAssignment(courseB._id, {
        title: "Course B HW",
        isPublished: true,
      });

      await Submission.create({
        assignment: assignA._id,
        student: student._id,
        status: "graded",
        grade: 90,
      });

      const studentRes = await GET_GRADEBOOK(
        buildRequest("GET", `/api/courses/${courseA._id}/gradebook`, { token: studentToken }),
        { params: Promise.resolve({ id: courseA._id.toString() }) }
      );
      expect((await parseResponse(studentRes)).status).toBe(403);

      for (const token of [teacherToken, ownerToken, adminToken]) {
        const res = await GET_GRADEBOOK(
          buildRequest("GET", `/api/courses/${courseA._id}/gradebook`, { token }),
          { params: Promise.resolve({ id: courseA._id.toString() }) }
        );
        const { status, data } = await parseResponse<{
          assignments: Array<{ title: string }>;
          gradebook: Array<{ grades: Array<{ grade: number | null }> }>;
        }>(res);

        expect(status).toBe(200);
        expect(data.assignments).toHaveLength(1);
        expect(data.assignments[0].title).toBe("Course A HW");
        expect(data.gradebook[0].grades[0].grade).toBe(90);
      }
    });
  });
});
