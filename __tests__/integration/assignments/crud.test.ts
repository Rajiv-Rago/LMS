import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestModule,
  createTestAssignment,
  createTestQuizAssignment,
  createTestEnrollment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import {
  GET,
  POST,
} from "@/app/api/courses/[id]/assignments/route";
import {
  GET as GET_ONE,
  PATCH,
  DELETE,
} from "@/app/api/courses/[id]/assignments/[assignmentId]/route";

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
  await clearTestDb();
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

describe("Assignment CRUD", () => {
  describe("GET /api/courses/[id]/assignments", () => {
    it("returns assignments for the course instructor", async () => {
      const { user: teacher, token } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestAssignment(course._id, { title: "HW 1", isPublished: true });
      await createTestAssignment(course._id, { title: "HW 2", isPublished: false });

      const request = buildRequest("GET", `/api/courses/${course._id}/assignments`, { token });
      const response = await GET(request, {
        params: Promise.resolve({ id: course._id.toString() }),
      });
      const { status, data } = await parseResponse<{ assignments: { title: string }[] }>(response);

      expect(status).toBe(200);
      expect(data.assignments).toHaveLength(2);
    });

    it("returns only published assignments for enrolled students", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestAssignment(course._id, { title: "Published", isPublished: true });
      await createTestAssignment(course._id, { title: "Draft", isPublished: false });

      // Enroll student
      await createTestEnrollment(course._id, student._id);

      const request = buildRequest("GET", `/api/courses/${course._id}/assignments`, {
        token: studentToken,
      });
      const response = await GET(request, {
        params: Promise.resolve({ id: course._id.toString() }),
      });
      const { status, data } = await parseResponse<{ assignments: { title: string }[] }>(response);

      expect(status).toBe(200);
      expect(data.assignments).toHaveLength(1);
      expect(data.assignments[0].title).toBe("Published");
    });

    it("returns 403 for non-enrolled users on published course", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { token: outsiderToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });

      const request = buildRequest("GET", `/api/courses/${course._id}/assignments`, {
        token: outsiderToken,
      });
      const response = await GET(request, {
        params: Promise.resolve({ id: course._id.toString() }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(403);
    });

    it("returns 404 for non-existent course", async () => {
      const { token } = await createTestUser({ role: "user" });
      const fakeId = "000000000000000000000000";

      const request = buildRequest("GET", `/api/courses/${fakeId}/assignments`, { token });
      const response = await GET(request, {
        params: Promise.resolve({ id: fakeId }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(404);
    });

    it("omits quiz questions, correct answers, and explanations for non-editors", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestEnrollment(course._id, student._id);
      await createTestQuizAssignment(course._id, {
        isPublished: true,
        quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: true },
      });

      const request = buildRequest("GET", `/api/courses/${course._id}/assignments`, {
        token: studentToken,
      });
      const response = await GET(request, {
        params: Promise.resolve({ id: course._id.toString() }),
      });
      const { status, data } = await parseResponse<{
        assignments: Array<Record<string, unknown>>;
      }>(response);

      expect(status).toBe(200);
      expect(data.assignments).toHaveLength(1);
      expect(data.assignments[0]).not.toHaveProperty("questions");
      expect(JSON.stringify(data.assignments[0])).not.toContain("correctAnswer");
      expect(JSON.stringify(data.assignments[0])).not.toContain("Basic addition");
    });

    it("includes full quiz questions and explanations for editors (instructor, owner, admin)", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
      const { user: owner, token: ownerToken } = await createTestUser({ role: "user" });
      const { token: adminToken } = await createTestUser({ role: "admin" });
      const { course } = await createTestCourse(teacher._id, {
        isPublished: true,
        owner: owner._id,
      });
      await createTestQuizAssignment(course._id, { isPublished: true });

      for (const token of [teacherToken, ownerToken, adminToken]) {
        const request = buildRequest("GET", `/api/courses/${course._id}/assignments`, { token });
        const response = await GET(request, {
          params: Promise.resolve({ id: course._id.toString() }),
        });
        const { status, data } = await parseResponse<{
          assignments: Array<{ questions: Array<{ correctAnswer: number; explanation: string }> }>;
        }>(response);

        expect(status).toBe(200);
        expect(data.assignments).toHaveLength(1);
        expect(data.assignments[0].questions).toHaveLength(3);
        expect(data.assignments[0].questions[0].correctAnswer).toBe(1);
        expect(data.assignments[0].questions[0].explanation).toBeTruthy();
      }
    });

    it("hides unpublished module title from non-editors but shows it to editors", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestEnrollment(course._id, student._id);

      const { module: draftMod } = await createTestModule(course._id, {
        title: "Secret Draft Module",
        isPublished: false,
      });
      const { module: pubMod } = await createTestModule(course._id, {
        title: "Public Module",
        isPublished: true,
      });

      const Assignment = (await import("@/lib/models/Assignment")).default;
      await Assignment.create({
        title: "A1",
        description: "Desc",
        course: course._id,
        module: draftMod._id,
        dueDate: new Date(Date.now() + 86400000),
        points: 10,
        isPublished: true,
      });
      await Assignment.create({
        title: "A2",
        description: "Desc",
        course: course._id,
        module: pubMod._id,
        dueDate: new Date(Date.now() + 172800000),
        points: 10,
        isPublished: true,
      });

      const studentRes = await GET(
        buildRequest("GET", `/api/courses/${course._id}/assignments`, { token: studentToken }),
        { params: Promise.resolve({ id: course._id.toString() }) }
      );
      const studentData = await parseResponse<{
        assignments: Array<{ title: string; module: { title: string } | null }>;
      }>(studentRes);

      expect(studentData.status).toBe(200);
      const a1 = studentData.data.assignments.find((a) => a.title === "A1");
      const a2 = studentData.data.assignments.find((a) => a.title === "A2");
      expect(a1?.module).toBeNull();
      expect(a2?.module?.title).toBe("Public Module");

      const teacherRes = await GET(
        buildRequest("GET", `/api/courses/${course._id}/assignments`, { token: teacherToken }),
        { params: Promise.resolve({ id: course._id.toString() }) }
      );
      const teacherData = await parseResponse<{
        assignments: Array<{ title: string; module: { title: string } | null }>;
      }>(teacherRes);

      expect(teacherData.status).toBe(200);
      expect(teacherData.data.assignments.find((a) => a.title === "A1")?.module?.title).toBe(
        "Secret Draft Module"
      );
    });
  });

  describe("POST /api/courses/[id]/assignments", () => {
    it("creates a standard assignment", async () => {
      const { user: teacher, token } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id);

      const request = buildRequest("POST", `/api/courses/${course._id}/assignments`, {
        token,
        body: {
          title: "New Assignment",
          description: "Test description",
          dueDate: new Date(Date.now() + 86400000).toISOString(),
          points: 100,
        },
      });
      const response = await POST(request, {
        params: Promise.resolve({ id: course._id.toString() }),
      });
      const { status, data } = await parseResponse<{ assignment: { title: string; points: number } }>(response);

      expect(status).toBe(201);
      expect(data.assignment.title).toBe("New Assignment");
      expect(data.assignment.points).toBe(100);
    });

    it("creates a quiz assignment", async () => {
      const { user: teacher, token } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id);

      const request = buildRequest("POST", `/api/courses/${course._id}/assignments`, {
        token,
        body: {
          title: "Quiz 1",
          description: "A quiz",
          dueDate: new Date(Date.now() + 86400000).toISOString(),
          points: 50,
          assignmentType: "quiz",
          questions: [
            {
              id: "q1",
              question: "What is 2+2?",
              options: ["3", "4", "5"],
              correctAnswer: 1,
              points: 10,
            },
          ],
          quizSettings: { timeLimit: 30, shuffleQuestions: true },
        },
      });
      const response = await POST(request, {
        params: Promise.resolve({ id: course._id.toString() }),
      });
      const { status, data } = await parseResponse<{
        assignment: { assignmentType: string; questions: unknown[] };
      }>(response);

      expect(status).toBe(201);
      expect(data.assignment.assignmentType).toBe("quiz");
      expect(data.assignment.questions).toHaveLength(1);
    });

    it("returns 401 for unauthenticated users", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id);

      const request = buildRequest("POST", `/api/courses/${course._id}/assignments`, {
        body: {
          title: "Test",
          description: "Test",
          dueDate: new Date().toISOString(),
          points: 10,
        },
      });
      const response = await POST(request, {
        params: Promise.resolve({ id: course._id.toString() }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(401);
    });

    it("returns 403 for students", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id);

      const request = buildRequest("POST", `/api/courses/${course._id}/assignments`, {
        token: studentToken,
        body: {
          title: "Test",
          description: "Test",
          dueDate: new Date().toISOString(),
          points: 10,
        },
      });
      const response = await POST(request, {
        params: Promise.resolve({ id: course._id.toString() }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(403);
    });

    it("returns 400 for invalid data", async () => {
      const { user: teacher, token } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id);

      const request = buildRequest("POST", `/api/courses/${course._id}/assignments`, {
        token,
        body: { title: "" }, // missing required fields
      });
      const response = await POST(request, {
        params: Promise.resolve({ id: course._id.toString() }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(400);
    });

    it("returns 404 when moduleId belongs to another course", async () => {
      const { user: teacher, token } = await createTestUser({ role: "user" });
      const { course: courseA } = await createTestCourse(teacher._id);
      const { course: courseB } = await createTestCourse(teacher._id);
      const { module: otherModule } = await createTestModule(courseB._id, { isPublished: true });

      const request = buildRequest("POST", `/api/courses/${courseA._id}/assignments`, {
        token,
        body: {
          title: "Cross-course module",
          description: "Test",
          moduleId: otherModule._id.toString(),
          dueDate: new Date(Date.now() + 86400000).toISOString(),
          points: 10,
        },
      });
      const response = await POST(request, {
        params: Promise.resolve({ id: courseA._id.toString() }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(404);
    });
  });

  describe("GET /api/courses/[id]/assignments/[assignmentId]", () => {
    it("returns assignment details for instructor", async () => {
      const { user: teacher, token } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
        assignmentType: "quiz",
      });

      const request = buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        { token }
      );
      const response = await GET_ONE(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{
        assignment: { title: string };
        permissions: { canEdit: boolean; canGrade: boolean };
      }>(response);

      expect(status).toBe(200);
      expect(data.permissions.canEdit).toBe(true);
      expect(data.permissions.canGrade).toBe(true);
    });

    it("strips quiz answers for students", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });

      await createTestEnrollment(course._id, student._id);

      const Assignment = (await import("@/lib/models/Assignment")).default;
      const assignment = await Assignment.create({
        title: "Quiz",
        description: "A quiz",
        course: course._id,
        dueDate: new Date(Date.now() + 86400000),
        points: 50,
        isPublished: true,
        assignmentType: "quiz",
        questions: [
          {
            id: "q1",
            question: "What is 2+2?",
            options: ["3", "4"],
            correctAnswer: 1,
            explanation: "Because math",
            points: 10,
          },
        ],
      });

      const request = buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        { token: studentToken }
      );
      const response = await GET_ONE(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{
        assignment: { questions: Record<string, unknown>[] };
      }>(response);

      expect(status).toBe(200);
      // correctAnswer and explanation should be stripped
      expect(data.assignment.questions[0]).not.toHaveProperty("correctAnswer");
      expect(data.assignment.questions[0]).not.toHaveProperty("explanation");
    });

    it("strips quiz answers after a quiz changes to another type", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestEnrollment(course._id, student._id);
      const { assignment } = await createTestQuizAssignment(course._id, { isPublished: true });
      const Assignment = (await import("@/lib/models/Assignment")).default;
      await Assignment.updateOne(
        { _id: assignment._id },
        { $set: { assignmentType: "standard" } }
      );

      const response = await GET_ONE(
        buildRequest("GET", `/api/courses/${course._id}/assignments/${assignment._id}`, { token }),
        {
          params: Promise.resolve({
            id: course._id.toString(),
            assignmentId: assignment._id.toString(),
          }),
        }
      );
      const { status, data } = await parseResponse<{ assignment: unknown }>(response);

      expect(status).toBe(200);
      expect(JSON.stringify(data)).not.toContain("correctAnswer");
      expect(JSON.stringify(data)).not.toContain("explanation");
    });

    it("returns 404 for unpublished assignment viewed by student", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });

      await createTestEnrollment(course._id, student._id);

      const { assignment } = await createTestAssignment(course._id, { isPublished: false });

      const request = buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        { token: studentToken }
      );
      const response = await GET_ONE(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(404);
    });

    it("strips per-question results from student submission when showCorrectAnswers is false", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestEnrollment(course._id, student._id);
      const { assignment } = await createTestQuizAssignment(course._id, {
        quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      await Submission.create({
        assignment: assignment._id,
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

      const request = buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        { token: studentToken }
      );
      const response = await GET_ONE(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{
        assignment: { questions: Record<string, unknown>[] };
        submission: { quizAttempts: Record<string, unknown>[] };
      }>(response);

      expect(status).toBe(200);
      expect(data.assignment.questions[0]).not.toHaveProperty("correctAnswer");
      expect(data.assignment.questions[0]).not.toHaveProperty("explanation");
      expect(data.submission.quizAttempts).toHaveLength(1);
      expect(data.submission.quizAttempts[0].score).toBe(20);
      expect(data.submission.quizAttempts[0]).not.toHaveProperty("answers");
      expect(JSON.stringify(data.submission)).not.toContain("isCorrect");
      expect(JSON.stringify(data.submission)).not.toContain("pointsEarned");
    });

    it("preserves full quiz questions and submission attempts for editors even when showCorrectAnswers is false", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: owner, token: ownerToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, {
        isPublished: true,
        owner: owner._id,
      });
      const { assignment } = await createTestQuizAssignment(course._id, {
        quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      await Submission.create({
        assignment: assignment._id,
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

      const request = buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        { token: ownerToken }
      );
      const response = await GET_ONE(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{
        assignment: { questions: Array<{ correctAnswer: number; explanation: string }> };
        submission: { quizAttempts: Array<{ answers: Array<{ isCorrect: boolean; pointsEarned: number }> }> };
      }>(response);

      expect(status).toBe(200);
      expect(data.assignment.questions[0].correctAnswer).toBe(1);
      expect(data.assignment.questions[0].explanation).toBeTruthy();
      expect(data.submission.quizAttempts[0].answers[0].isCorrect).toBe(true);
      expect(data.submission.quizAttempts[0].answers[0].pointsEarned).toBe(10);
    });

    it("hides unpublished module from non-editors on assignment detail", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await createTestEnrollment(course._id, student._id);
      const { module: draftMod } = await createTestModule(course._id, {
        title: "Hidden Module",
        isPublished: false,
      });
      const Assignment = (await import("@/lib/models/Assignment")).default;
      const assignment = await Assignment.create({
        title: "Published Assignment",
        description: "Desc",
        course: course._id,
        module: draftMod._id,
        dueDate: new Date(Date.now() + 86400000),
        points: 10,
        isPublished: true,
      });

      const studentRes = await GET_ONE(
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
      const studentData = await parseResponse<{ assignment: { module: unknown } }>(studentRes);
      expect(studentData.status).toBe(200);
      expect(studentData.data.assignment.module).toBeNull();

      const teacherRes = await GET_ONE(
        buildRequest("GET", `/api/courses/${course._id}/assignments/${assignment._id}`, {
          token: teacherToken,
        }),
        {
          params: Promise.resolve({
            id: course._id.toString(),
            assignmentId: assignment._id.toString(),
          }),
        }
      );
      const teacherData = await parseResponse<{ assignment: { module: { title: string } } }>(
        teacherRes
      );
      expect(teacherData.status).toBe(200);
      expect(teacherData.data.assignment.module.title).toBe("Hidden Module");
    });

    it("returns 404 when assignment belongs to another course", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
      const { course: courseA } = await createTestCourse(teacher._id, { isPublished: true });
      const { course: courseB } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment: assignmentB } = await createTestAssignment(courseB._id, {
        isPublished: true,
      });

      const res = await GET_ONE(
        buildRequest("GET", `/api/courses/${courseA._id}/assignments/${assignmentB._id}`, {
          token: teacherToken,
        }),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: assignmentB._id.toString(),
          }),
        }
      );
      expect((await parseResponse(res)).status).toBe(404);
    });
  });

  describe("PATCH /api/courses/[id]/assignments/[assignmentId]", () => {
    it("updates assignment fields", async () => {
      const { user: teacher, token } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id);
      const { assignment } = await createTestAssignment(course._id);

      const request = buildRequest(
        "PATCH",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        {
          token,
          body: { title: "Updated Title", points: 200 },
        }
      );
      const response = await PATCH(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{
        assignment: { title: string; points: number };
      }>(response);

      expect(status).toBe(200);
      expect(data.assignment.title).toBe("Updated Title");
      expect(data.assignment.points).toBe(200);
    });

    it("returns 403 for non-instructor", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id);
      const { assignment } = await createTestAssignment(course._id);

      const request = buildRequest(
        "PATCH",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        { token: studentToken, body: { title: "Hacked" } }
      );
      const response = await PATCH(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(403);
    });

    it("returns 404 when updating an assignment from another course or linking a foreign module", async () => {
      const { user: teacher, token } = await createTestUser({ role: "user" });
      const { course: courseA } = await createTestCourse(teacher._id);
      const { course: courseB } = await createTestCourse(teacher._id);
      const { assignment: assignmentA } = await createTestAssignment(courseA._id);
      const { assignment: assignmentB } = await createTestAssignment(courseB._id);
      const { module: moduleB } = await createTestModule(courseB._id, { isPublished: true });

      const crossAssignment = await PATCH(
        buildRequest("PATCH", `/api/courses/${courseA._id}/assignments/${assignmentB._id}`, {
          token,
          body: { title: "Cross course" },
        }),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: assignmentB._id.toString(),
          }),
        }
      );
      expect((await parseResponse(crossAssignment)).status).toBe(404);

      const crossModule = await PATCH(
        buildRequest("PATCH", `/api/courses/${courseA._id}/assignments/${assignmentA._id}`, {
          token,
          body: { moduleId: moduleB._id.toString() },
        }),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: assignmentA._id.toString(),
          }),
        }
      );
      expect((await parseResponse(crossModule)).status).toBe(404);
    });
  });

  describe("DELETE /api/courses/[id]/assignments/[assignmentId]", () => {
    it("deletes assignment and cascades to submissions", async () => {
      const { user: teacher, token } = await createTestUser({ role: "user" });
      const { user: student } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id);
      const { assignment } = await createTestAssignment(course._id);

      // Create a submission
      const Submission = (await import("@/lib/models/Submission")).default;
      await Submission.create({
        assignment: assignment._id,
        student: student._id,
        content: "My answer",
        status: "submitted",
      });

      const request = buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        { token }
      );
      const response = await DELETE(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{ message: string }>(response);

      expect(status).toBe(200);
      expect(data.message).toContain("deleted");

      // Verify cascade
      const remainingSubmissions = await Submission.countDocuments({
        assignment: assignment._id,
      });
      expect(remainingSubmissions).toBe(0);
    });

    it("returns 403 for non-instructor", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id);
      const { assignment } = await createTestAssignment(course._id);

      const request = buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        { token: studentToken }
      );
      const response = await DELETE(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(403);
    });

    it("returns 404 when deleting an assignment belonging to another course", async () => {
      const { user: teacher, token } = await createTestUser({ role: "user" });
      const { course: courseA } = await createTestCourse(teacher._id);
      const { course: courseB } = await createTestCourse(teacher._id);
      const { assignment: assignmentB } = await createTestAssignment(courseB._id);

      const res = await DELETE(
        buildRequest("DELETE", `/api/courses/${courseA._id}/assignments/${assignmentB._id}`, {
          token,
        }),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: assignmentB._id.toString(),
          }),
        }
      );
      expect((await parseResponse(res)).status).toBe(404);
    });
  });
});
