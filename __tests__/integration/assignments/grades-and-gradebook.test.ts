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
import Course from "@/lib/models/Course";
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

    it("finalizes expired quiz drafts, scales legacy unscaled grades once, and preserves manual grades", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestEnrollment(course._id, student._id);

      const { assignment: expiredQuiz } = await createTestQuizAssignment(course._id, {
        title: "Expired Quiz",
        points: 50,
        quizSettings: { timeLimit: 1, shuffleQuestions: false, showCorrectAnswers: false },
      });
      const { assignment: legacyQuiz } = await createTestQuizAssignment(course._id, {
        title: "Legacy Quiz",
        points: 100,
        quizSettings: { timeLimit: 10, shuffleQuestions: false, showCorrectAnswers: false },
      });
      const { assignment: manualQuiz } = await createTestQuizAssignment(course._id, {
        title: "Manual Quiz",
        points: 100,
        quizSettings: { timeLimit: 10, shuffleQuestions: false, showCorrectAnswers: false },
      });

      // Expired draft: 1 of 3 correct (10/30 raw -> 16.67 of 50)
      await Submission.create({
        assignment: expiredQuiz._id,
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

      // Legacy raw unscaled grade (no gradeScaled, no gradedBy): 10/30 raw -> 33.33 of 100
      await Submission.create({
        assignment: legacyQuiz._id,
        student: student._id,
        status: "graded",
        grade: 10,
        bestScore: 10,
        quizAttempts: [
          {
            attemptNumber: 1,
            score: 10,
            startedAt: new Date(Date.now() - 60_000),
            completedAt: new Date(),
            answers: [],
          },
        ],
      });

      // Instructor manual grade override (10 raw bestScore, manual grade 10 with gradedBy) -> stays 10
      await Submission.create({
        assignment: manualQuiz._id,
        student: student._id,
        status: "graded",
        grade: 10,
        bestScore: 10,
        gradedBy: teacher._id,
        quizAttempts: [
          {
            attemptNumber: 1,
            score: 10,
            startedAt: new Date(Date.now() - 60_000),
            completedAt: new Date(),
            answers: [],
          },
        ],
      });

      const res = await GET_GRADES(
        buildRequest("GET", `/api/courses/${course._id}/grades`, { token: studentToken }),
        { params: Promise.resolve({ id: course._id.toString() }) }
      );
      const { status, data } = await parseResponse<{
        grades: Array<{
          assignment: { title: string };
          submission: { grade: number; status: string } | null;
        }>;
        summary: {
          totalAssignments: number;
          gradedCount: number;
          totalPoints: number;
          earnedPoints: number;
          percentage: number;
        };
      }>(res);

      expect(status).toBe(200);
      const byTitle = new Map(data.grades.map((g) => [g.assignment.title, g.submission]));
      expect(byTitle.get("Expired Quiz")?.grade).toBe(16.67);
      expect(byTitle.get("Expired Quiz")?.status).toBe("graded");
      expect(byTitle.get("Legacy Quiz")?.grade).toBe(33.33);
      expect(byTitle.get("Manual Quiz")?.grade).toBe(10);
      expect(data.summary.totalPoints).toBe(250);
      expect(data.summary.earnedPoints).toBe(60);
      expect(data.summary.gradedCount).toBe(3);

      // Legacy record in DB was not mutated and second read returns identical scaled score
      const legacyDoc = await Submission.findOne({
        assignment: legacyQuiz._id,
        student: student._id,
      });
      expect(legacyDoc!.grade).toBe(10);
      const res2 = await GET_GRADES(
        buildRequest("GET", `/api/courses/${course._id}/grades`, { token: studentToken }),
        { params: Promise.resolve({ id: course._id.toString() }) }
      );
      const data2 = (
        await parseResponse<{
          grades: Array<{ assignment: { title: string }; submission: { grade: number } | null }>;
        }>(res2)
      ).data;
      expect(
        data2.grades.find((g) => g.assignment.title === "Legacy Quiz")?.submission?.grade
      ).toBe(33.33);
    });
  });

  describe("concurrent expiry finalisation", () => {
    it("grades an expired attempt once when grades and gradebook read it together", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestEnrollment(course._id, student._id);
      const { assignment } = await createTestQuizAssignment(course._id, {
        points: 60,
        quizSettings: { timeLimit: 1, shuffleQuestions: false, showCorrectAnswers: false },
      });
      await Submission.create({
        assignment: assignment._id,
        student: student._id,
        status: "draft",
        quizAttempts: [
          {
            attemptNumber: 1,
            draft: [{ questionId: "q1", selectedAnswer: 1 }],
            answers: [],
            score: 0,
            startedAt: new Date(Date.now() - 120_000),
          },
        ],
      });
      const params = () => ({ params: Promise.resolve({ id: course._id.toString() }) });

      const responses = await Promise.all([
        GET_GRADES(buildRequest("GET", "/api/grades", { token: studentToken }), params()),
        GET_GRADES(buildRequest("GET", "/api/grades", { token: studentToken }), params()),
        GET_GRADEBOOK(buildRequest("GET", "/api/gradebook", { token: teacherToken }), params()),
      ]);

      expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
      const stored = await Submission.findOne({ assignment: assignment._id });
      expect(stored!.grade).toBe(20);
      expect(stored!.__v).toBe(1);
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

    it("uses minimal projections, reloads full attempts only for expired quizzes, and scales legacy grades", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
      const { user: student1 } = await createTestUser({ role: "user", name: "Alice" });
      const { user: student2 } = await createTestUser({ role: "user", name: "Bob" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestEnrollment(course._id, student1._id);
      await createTestEnrollment(course._id, student2._id);

      const { assignment: quiz } = await createTestQuizAssignment(course._id, {
        title: "Midterm Quiz",
        points: 100,
        quizSettings: { timeLimit: 2, shuffleQuestions: false, showCorrectAnswers: false },
      });

      // Student 1: expired draft with 2 of 3 correct (20/30 raw -> 66.67 of 100)
      await Submission.create({
        assignment: quiz._id,
        student: student1._id,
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
            startedAt: new Date(Date.now() - 5 * 60_000),
          },
        ],
      });

      // Student 2: legacy unscaled raw grade (10/30 raw -> 33.33 of 100)
      await Submission.create({
        assignment: quiz._id,
        student: student2._id,
        status: "graded",
        grade: 10,
        bestScore: 10,
        quizAttempts: [
          {
            attemptNumber: 1,
            score: 10,
            startedAt: new Date(Date.now() - 60_000),
            completedAt: new Date(),
            answers: [{ questionId: "q1", selectedAnswer: 1, isCorrect: true, pointsEarned: 10 }],
          },
        ],
      });

      const courseSpy = jest.spyOn(Course, "findById");
      const assignmentSpy = jest.spyOn(Assignment, "find");
      const submissionSpy = jest.spyOn(Submission, "find");

      try {
        // First request: 1 expired candidate -> 2 Submission.find calls (lightweight + expired reload)
        const res1 = await GET_GRADEBOOK(
          buildRequest("GET", `/api/courses/${course._id}/gradebook`, { token: teacherToken }),
          { params: Promise.resolve({ id: course._id.toString() }) }
        );
        const first = await parseResponse<{
          gradebook: Array<{
            student: { name: string };
            grades: Array<{ grade: number | null; status: string }>;
            earnedPoints: number;
          }>;
        }>(res1);

        expect(first.status).toBe(200);
        const byName = new Map(first.data.gradebook.map((row) => [row.student.name, row]));
        expect(byName.get("Alice")?.grades[0]).toMatchObject({ grade: 66.67, status: "graded" });
        expect(byName.get("Bob")?.grades[0]).toMatchObject({ grade: 33.33, status: "graded" });

        // Verify minimal projections
        expect(courseSpy.mock.calls[0][1]).toBe(
          "instructor owner sharedWith accessLevel moderationRemovedAt"
        );
        expect(assignmentSpy.mock.calls[0][1]).toBe(
          "title points dueDate assignmentType quizSettings.timeLimit questions.id questions.correctAnswer questions.points"
        );
        expect(submissionSpy).toHaveBeenCalledTimes(2);
        const firstProjection = String(submissionSpy.mock.calls[0][1]);
        expect(firstProjection).not.toContain("quizAttempts.answers");
        expect(firstProjection).not.toContain("quizAttempts.draft");
        expect(firstProjection).toContain("quizAttempts.startedAt");
        expect(firstProjection).toContain("gradeScaled");
        expect(String(submissionSpy.mock.calls[1][1])).toContain("quizAttempts __v");

        // Second request: no expired candidates remain -> only 1 Submission.find call!
        submissionSpy.mockClear();
        const res2 = await GET_GRADEBOOK(
          buildRequest("GET", `/api/courses/${course._id}/gradebook`, { token: teacherToken }),
          { params: Promise.resolve({ id: course._id.toString() }) }
        );
        const second = await parseResponse<{
          gradebook: Array<{ student: { name: string }; grades: Array<{ grade: number | null }> }>;
        }>(res2);
        expect(second.status).toBe(200);
        expect(submissionSpy).toHaveBeenCalledTimes(1);
        const byName2 = new Map(second.data.gradebook.map((row) => [row.student.name, row]));
        expect(byName2.get("Alice")?.grades[0].grade).toBe(66.67);
        expect(byName2.get("Bob")?.grades[0].grade).toBe(33.33);
      } finally {
        courseSpy.mockRestore();
        assignmentSpy.mockRestore();
        submissionSpy.mockRestore();
      }
    });
  });
});
