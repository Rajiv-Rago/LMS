import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestAssignment,
  createTestQuizAssignment,
  createTestEnrollment,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import {
  GET as LIST_SUBMISSIONS,
  POST as CREATE_SUBMISSION,
} from "@/app/api/courses/[id]/assignments/[assignmentId]/submissions/route";
import {
  GET as GET_SUBMISSION,
  PATCH as GRADE_SUBMISSION,
} from "@/app/api/courses/[id]/assignments/[assignmentId]/submissions/[submissionId]/route";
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

async function enrollStudent(courseId: string, studentId: string) {
  await createTestEnrollment(courseId, studentId);
}

describe("Submissions", () => {
  describe("POST /api/courses/[id]/assignments/[assignmentId]/submissions", () => {
    it("creates a submission for an enrolled student", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({
        role: "user",
      });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      await enrollStudent(course._id.toString(), student._id.toString());

      const request = buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions`,
        {
          token: studentToken,
          body: { content: "My answer", status: "submitted" },
        }
      );
      const response = await CREATE_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{
        submission: { content: string; status: string; submittedAt: string };
      }>(response);

      expect(status).toBe(200);
      expect(data.submission.content).toBe("My answer");
      expect(data.submission.status).toBe("submitted");
      expect(data.submission.submittedAt).toBeDefined();
    });

    it("saves a draft without submitting", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({
        role: "user",
      });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      await enrollStudent(course._id.toString(), student._id.toString());

      const request = buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions`,
        {
          token: studentToken,
          body: { content: "Work in progress", status: "draft" },
        }
      );
      const response = await CREATE_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{
        submission: { status: string };
      }>(response);

      expect(status).toBe(200);
      expect(data.submission.status).toBe("draft");
    });

    it("returns 403 for non-enrolled students", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      const request = buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions`,
        {
          token: studentToken,
          body: { content: "My answer", status: "submitted" },
        }
      );
      const response = await CREATE_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(403);
    });

    it("returns 404 for unpublished assignments for non-editors", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({
        role: "user",
      });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: false,
      });

      await enrollStudent(course._id.toString(), student._id.toString());

      const request = buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions`,
        {
          token: studentToken,
          body: { content: "My answer", status: "submitted" },
        }
      );
      const response = await CREATE_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(404);
    });

    it("rejects quiz assignments on POST submissions", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment: quiz } = await createTestQuizAssignment(course._id, {
        isPublished: true,
      });
      await enrollStudent(course._id.toString(), student._id.toString());

      const request = buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${quiz._id}/submissions`,
        {
          token: studentToken,
          body: { content: "Bypass quiz", status: "submitted" },
        }
      );
      const response = await CREATE_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: quiz._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{ error: string }>(response);

      expect(status).toBe(400);
      expect(data.error.toLowerCase()).toContain("quiz");
    });

    it("returns 404 on POST submissions when assignment belongs to another course", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course: courseA } = await createTestCourse(teacher._id, { isPublished: true });
      const { course: courseB } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment: assignmentB } = await createTestAssignment(courseB._id, {
        isPublished: true,
      });
      await enrollStudent(courseA._id.toString(), student._id.toString());

      const response = await CREATE_SUBMISSION(
        buildRequest(
          "POST",
          `/api/courses/${courseA._id}/assignments/${assignmentB._id}/submissions`,
          {
            token: studentToken,
            body: { content: "Cross-course", status: "submitted" },
          }
        ),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: assignmentB._id.toString(),
          }),
        }
      );
      expect((await parseResponse(response)).status).toBe(404);
    });

    it("prevents modifying a graded submission", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({
        role: "user",
      });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      await enrollStudent(course._id.toString(), student._id.toString());

      // Create a graded submission directly
      const Submission = (await import("@/lib/models/Submission")).default;
      await Submission.create({
        assignment: assignment._id,
        student: student._id,
        content: "Original answer",
        status: "graded",
        grade: 90,
      });

      const request = buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions`,
        {
          token: studentToken,
          body: { content: "Updated answer" },
        }
      );
      const response = await CREATE_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{ error: string }>(response);

      expect(status).toBe(400);
      expect(data.error).toContain("graded");
    });

    it("updates an existing draft submission", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({
        role: "user",
      });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      await enrollStudent(course._id.toString(), student._id.toString());

      // Create initial draft
      const Submission = (await import("@/lib/models/Submission")).default;
      await Submission.create({
        assignment: assignment._id,
        student: student._id,
        content: "Draft answer",
        status: "draft",
      });

      // Update the draft
      const request = buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions`,
        {
          token: studentToken,
          body: { content: "Final answer", status: "submitted" },
        }
      );
      const response = await CREATE_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{
        submission: { content: string; status: string };
      }>(response);

      expect(status).toBe(200);
      expect(data.submission.content).toBe("Final answer");
      expect(data.submission.status).toBe("submitted");
    });
  });

  describe("GET /api/courses/[id]/assignments/[assignmentId]/submissions", () => {
    it("lists submissions for instructor", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({
        role: "user",
      });
      const { user: student } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      await Submission.create({
        assignment: assignment._id,
        student: student._id,
        content: "Answer",
        status: "submitted",
        submittedAt: new Date(),
      });

      const request = buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions`,
        { token: teacherToken }
      );
      const response = await LIST_SUBMISSIONS(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{
        submissions: { content: string }[];
      }>(response);

      expect(status).toBe(200);
      expect(data.submissions).toHaveLength(1);
    });

    it("returns 403 for students", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      const request = buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions`,
        { token: studentToken }
      );
      const response = await LIST_SUBMISSIONS(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(403);
    });

    it("returns 404 when listing submissions for an assignment from another course", async () => {
      const { user: teacherA, token: teacherAToken } = await createTestUser({ role: "user" });
      const { user: teacherB } = await createTestUser({ role: "user" });
      const { user: student } = await createTestUser({ role: "user" });
      const { course: courseA } = await createTestCourse(teacherA._id, { isPublished: true });
      const { course: courseB } = await createTestCourse(teacherB._id, { isPublished: true });
      await enrollStudent(courseA._id.toString(), student._id.toString());
      const { assignment: assignmentB } = await createTestAssignment(courseB._id, {
        isPublished: true,
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      await Submission.create({
        assignment: assignmentB._id,
        student: student._id,
        content: "Private B submission",
        status: "submitted",
      });

      const response = await LIST_SUBMISSIONS(
        buildRequest(
          "GET",
          `/api/courses/${courseA._id}/assignments/${assignmentB._id}/submissions`,
          { token: teacherAToken }
        ),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: assignmentB._id.toString(),
          }),
        }
      );
      expect((await parseResponse(response)).status).toBe(404);
    });

    it("returns full quiz attempt answers to course editors even when showCorrectAnswers is false", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
      const { user: student } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment: quiz } = await createTestQuizAssignment(course._id, {
        quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      await Submission.create({
        assignment: quiz._id,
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

      const response = await LIST_SUBMISSIONS(
        buildRequest(
          "GET",
          `/api/courses/${course._id}/assignments/${quiz._id}/submissions`,
          { token: teacherToken }
        ),
        {
          params: Promise.resolve({
            id: course._id.toString(),
            assignmentId: quiz._id.toString(),
          }),
        }
      );
      const { status, data } = await parseResponse<{
        submissions: Array<{
          quizAttempts: Array<{ answers: Array<{ isCorrect: boolean; pointsEarned: number }> }>;
        }>;
      }>(response);

      expect(status).toBe(200);
      expect(data.submissions[0].quizAttempts[0].answers[0].isCorrect).toBe(true);
      expect(data.submissions[0].quizAttempts[0].answers[0].pointsEarned).toBe(10);
    });
  });

  describe("PATCH /api/courses/[id]/assignments/[assignmentId]/submissions/[submissionId] (grade)", () => {
    it("grades a submitted assignment", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({
        role: "user",
      });
      const { user: student } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      const submission = await Submission.create({
        assignment: assignment._id,
        student: student._id,
        content: "Answer",
        status: "submitted",
        submittedAt: new Date(),
      });

      const request = buildRequest(
        "PATCH",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions/${submission._id}`,
        {
          token: teacherToken,
          body: { grade: 85, feedback: "Good work" },
        }
      );
      const response = await GRADE_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
          submissionId: submission._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{
        submission: { grade: number; feedback: string; status: string };
      }>(response);

      expect(status).toBe(200);
      expect(data.submission.grade).toBe(85);
      expect(data.submission.feedback).toBe("Good work");
      expect(data.submission.status).toBe("graded");
    });

    it("returns 400 when grading a draft submission", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({
        role: "user",
      });
      const { user: student } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      const submission = await Submission.create({
        assignment: assignment._id,
        student: student._id,
        content: "Draft",
        status: "draft",
      });

      const request = buildRequest(
        "PATCH",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions/${submission._id}`,
        {
          token: teacherToken,
          body: { grade: 50 },
        }
      );
      const response = await GRADE_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
          submissionId: submission._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{ error: string }>(response);

      expect(status).toBe(400);
      expect(data.error).toContain("submitted");
    });

    it("returns 403 for students trying to grade", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({
        role: "user",
      });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      const submission = await Submission.create({
        assignment: assignment._id,
        student: student._id,
        content: "Answer",
        status: "submitted",
        submittedAt: new Date(),
      });

      const request = buildRequest(
        "PATCH",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions/${submission._id}`,
        {
          token: studentToken,
          body: { grade: 100 },
        }
      );
      const response = await GRADE_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
          submissionId: submission._id.toString(),
        }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(403);
    });

    it("returns 404 when grading a submission whose assignment belongs to another course or mismatched assignment", async () => {
      const { user: teacherA, token: teacherAToken } = await createTestUser({ role: "user" });
      const { user: teacherB } = await createTestUser({ role: "user" });
      const { user: student } = await createTestUser({ role: "user" });
      const { course: courseA } = await createTestCourse(teacherA._id, { isPublished: true });
      const { course: courseB } = await createTestCourse(teacherB._id, { isPublished: true });
      await enrollStudent(courseA._id.toString(), student._id.toString());
      const { assignment: assignmentA } = await createTestAssignment(courseA._id, {
        isPublished: true,
      });
      const { assignment: assignmentB } = await createTestAssignment(courseB._id, {
        isPublished: true,
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      const subB = await Submission.create({
        assignment: assignmentB._id,
        student: student._id,
        content: "Answer B",
        status: "submitted",
        submittedAt: new Date(),
      });

      const crossCourseRes = await GRADE_SUBMISSION(
        buildRequest(
          "PATCH",
          `/api/courses/${courseA._id}/assignments/${assignmentB._id}/submissions/${subB._id}`,
          { token: teacherAToken, body: { grade: 100 } }
        ),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: assignmentB._id.toString(),
            submissionId: subB._id.toString(),
          }),
        }
      );
      expect((await parseResponse(crossCourseRes)).status).toBe(404);

      const mismatchedAssignmentRes = await GRADE_SUBMISSION(
        buildRequest(
          "PATCH",
          `/api/courses/${courseA._id}/assignments/${assignmentA._id}/submissions/${subB._id}`,
          { token: teacherAToken, body: { grade: 100 } }
        ),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: assignmentA._id.toString(),
            submissionId: subB._id.toString(),
          }),
        }
      );
      expect((await parseResponse(mismatchedAssignmentRes)).status).toBe(404);
    });
  });

  describe("GET /api/courses/[id]/assignments/[assignmentId]/submissions/[submissionId]", () => {
    it("allows enrolled student to view own submission", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({
        role: "user",
      });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await enrollStudent(course._id.toString(), student._id.toString());
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      const submission = await Submission.create({
        assignment: assignment._id,
        student: student._id,
        content: "My answer",
        status: "submitted",
        submittedAt: new Date(),
      });

      const request = buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions/${submission._id}`,
        { token: studentToken }
      );
      const response = await GET_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
          submissionId: submission._id.toString(),
        }),
      });
      const { status, data } = await parseResponse<{
        permissions: { canGrade: boolean; canEdit: boolean };
      }>(response);

      expect(status).toBe(200);
      expect(data.permissions.canGrade).toBe(false);
      expect(data.permissions.canEdit).toBe(true);
    });

    it("lets an instructor view work from a deleted account", async () => {
      const { user: teacher, token } = await createTestUser({ role: "user" });
      const { user: student } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      const { assignment } = await createTestAssignment(course._id, { isPublished: true });

      const Submission = (await import("@/lib/models/Submission")).default;
      const submission = await Submission.create({
        assignment: assignment._id,
        student: student._id,
        content: "Kept work",
        status: "submitted",
        submittedAt: new Date(),
      });
      const User = (await import("@/lib/models/User")).default;
      await User.updateOne({ _id: student._id }, { $set: { deletedAt: new Date() } });

      const response = await GET_SUBMISSION(
        buildRequest(
          "GET",
          `/api/courses/${course._id}/assignments/${assignment._id}/submissions/${submission._id}`,
          { token }
        ),
        {
          params: Promise.resolve({
            id: course._id.toString(),
            assignmentId: assignment._id.toString(),
            submissionId: submission._id.toString(),
          }),
        }
      );
      const { status, data } = await parseResponse<{
        submission: { content: string; student: unknown };
      }>(response);

      expect(status).toBe(200);
      expect(data.submission.content).toBe("Kept work");
      expect(data.submission.student).toBeNull();
    });

    it("returns 404 for other enrolled students viewing submission", async () => {
      const { user: teacher } = await createTestUser({ role: "user" });
      const { user: student } = await createTestUser({ role: "user" });
      const { user: otherStudent, token: otherToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await enrollStudent(course._id.toString(), student._id.toString());
      await enrollStudent(course._id.toString(), otherStudent._id.toString());
      const { assignment } = await createTestAssignment(course._id, {
        isPublished: true,
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      const submission = await Submission.create({
        assignment: assignment._id,
        student: student._id,
        content: "My answer",
        status: "submitted",
        submittedAt: new Date(),
      });

      const request = buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions/${submission._id}`,
        { token: otherToken }
      );
      const response = await GET_SUBMISSION(request, {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
          submissionId: submission._id.toString(),
        }),
      });
      const { status } = await parseResponse(response);

      expect(status).toBe(404);
    });

    it("strips per-question quiz results for student when showCorrectAnswers is false, but preserves them for editors", async () => {
      const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course } = await createTestCourse(teacher._id, { isPublished: true });
      await enrollStudent(course._id.toString(), student._id.toString());
      const { assignment: quiz } = await createTestQuizAssignment(course._id, {
        quizSettings: { timeLimit: 30, shuffleQuestions: false, showCorrectAnswers: false },
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      const submission = await Submission.create({
        assignment: quiz._id,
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
              { questionId: "q2", selectedAnswer: 0, isCorrect: false, pointsEarned: 0 },
            ],
          },
        ],
      });

      const studentRes = await GET_SUBMISSION(
        buildRequest(
          "GET",
          `/api/courses/${course._id}/assignments/${quiz._id}/submissions/${submission._id}`,
          { token: studentToken }
        ),
        {
          params: Promise.resolve({
            id: course._id.toString(),
            assignmentId: quiz._id.toString(),
            submissionId: submission._id.toString(),
          }),
        }
      );
      const studentData = await parseResponse<{
        submission: { quizAttempts: Record<string, unknown>[] };
      }>(studentRes);
      expect(studentData.status).toBe(200);
      expect(studentData.data.submission.quizAttempts[0].score).toBe(10);
      expect(studentData.data.submission.quizAttempts[0]).not.toHaveProperty("answers");
      expect(JSON.stringify(studentData.data.submission)).not.toContain("isCorrect");
      expect(JSON.stringify(studentData.data.submission)).not.toContain("pointsEarned");

      const teacherRes = await GET_SUBMISSION(
        buildRequest(
          "GET",
          `/api/courses/${course._id}/assignments/${quiz._id}/submissions/${submission._id}`,
          { token: teacherToken }
        ),
        {
          params: Promise.resolve({
            id: course._id.toString(),
            assignmentId: quiz._id.toString(),
            submissionId: submission._id.toString(),
          }),
        }
      );
      const teacherData = await parseResponse<{
        submission: {
          quizAttempts: Array<{ answers: Array<{ isCorrect: boolean; pointsEarned: number }> }>;
        };
      }>(teacherRes);
      expect(teacherData.status).toBe(200);
      expect(teacherData.data.submission.quizAttempts[0].answers[0].isCorrect).toBe(true);
      expect(teacherData.data.submission.quizAttempts[0].answers[0].pointsEarned).toBe(10);
    });

    it("returns 404 for cross-course assignment, mismatched submission, or unpublished assignment viewed by student", async () => {
      const { user: teacherA, token: teacherAToken } = await createTestUser({ role: "user" });
      const { user: teacherB } = await createTestUser({ role: "user" });
      const { user: student, token: studentToken } = await createTestUser({ role: "user" });
      const { course: courseA } = await createTestCourse(teacherA._id, { isPublished: true });
      const { course: courseB } = await createTestCourse(teacherB._id, { isPublished: true });
      await enrollStudent(courseA._id.toString(), student._id.toString());
      const { assignment: assignmentA1 } = await createTestAssignment(courseA._id, {
        isPublished: true,
      });
      const { assignment: unpublishedA } = await createTestAssignment(courseA._id, {
        isPublished: false,
      });
      const { assignment: assignmentB } = await createTestAssignment(courseB._id, {
        isPublished: true,
      });

      const Submission = (await import("@/lib/models/Submission")).default;
      const subUnpub = await Submission.create({
        assignment: unpublishedA._id,
        student: student._id,
        content: "Hidden",
        status: "submitted",
      });
      const subB = await Submission.create({
        assignment: assignmentB._id,
        student: student._id,
        content: "B submission",
        status: "submitted",
      });

      const crossCourse = await GET_SUBMISSION(
        buildRequest(
          "GET",
          `/api/courses/${courseA._id}/assignments/${assignmentB._id}/submissions/${subB._id}`,
          { token: teacherAToken }
        ),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: assignmentB._id.toString(),
            submissionId: subB._id.toString(),
          }),
        }
      );
      expect((await parseResponse(crossCourse)).status).toBe(404);

      const wrongAssignment = await GET_SUBMISSION(
        buildRequest(
          "GET",
          `/api/courses/${courseA._id}/assignments/${assignmentA1._id}/submissions/${subB._id}`,
          { token: teacherAToken }
        ),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: assignmentA1._id.toString(),
            submissionId: subB._id.toString(),
          }),
        }
      );
      expect((await parseResponse(wrongAssignment)).status).toBe(404);

      const unpubStudent = await GET_SUBMISSION(
        buildRequest(
          "GET",
          `/api/courses/${courseA._id}/assignments/${unpublishedA._id}/submissions/${subUnpub._id}`,
          { token: studentToken }
        ),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: unpublishedA._id.toString(),
            submissionId: subUnpub._id.toString(),
          }),
        }
      );
      expect((await parseResponse(unpubStudent)).status).toBe(404);

      const unpubTeacher = await GET_SUBMISSION(
        buildRequest(
          "GET",
          `/api/courses/${courseA._id}/assignments/${unpublishedA._id}/submissions/${subUnpub._id}`,
          { token: teacherAToken }
        ),
        {
          params: Promise.resolve({
            id: courseA._id.toString(),
            assignmentId: unpublishedA._id.toString(),
            submissionId: subUnpub._id.toString(),
          }),
        }
      );
      expect((await parseResponse(unpubTeacher)).status).toBe(200);
    });
  });
});

describe("conflicting and converted submissions", () => {
  async function setup() {
    const { user: teacher, token: teacherToken } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({ role: "user" });
    const { course } = await createTestCourse(teacher._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestAssignment(course._id, { isPublished: true });
    const submission = await Submission.create({
      assignment: assignment._id,
      student: student._id,
      status: "submitted",
    });
    const ids = {
      id: course._id.toString(),
      assignmentId: assignment._id.toString(),
      submissionId: submission._id.toString(),
    };
    return { teacherToken, studentToken, submission, params: () => ({ params: Promise.resolve(ids) }) };
  }

  it("answers 409 when the submission changes during manual grading", async () => {
    const { teacherToken, submission, params } = await setup();
    const save = Submission.prototype.save;
    const spy = jest
      .spyOn(Submission.prototype, "save")
      .mockImplementationOnce(async function (this: InstanceType<typeof Submission>) {
        await Submission.collection.updateOne({ _id: submission._id }, { $inc: { __v: 1 } });
        return save.call(this);
      });
    try {
      const { status, data } = await parseResponse<{ error: string }>(
        await GRADE_SUBMISSION(
          buildRequest("PATCH", "/api/x", { token: teacherToken, body: { grade: 80 } }),
          params()
        )
      );
      expect(status).toBe(409);
      expect(data.error).toContain("Reload and try again");
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps the grade when a student saves a draft while it is being graded", async () => {
    const { teacherToken, studentToken, submission, params } = await setup();
    const update = Submission.findOneAndUpdate.bind(Submission);
    const spy = jest.spyOn(Submission, "findOneAndUpdate").mockImplementationOnce(((
      ...args: Parameters<typeof update>
    ) =>
      GRADE_SUBMISSION(
        buildRequest("PATCH", "/api/x", { token: teacherToken, body: { grade: 80 } }),
        params()
      ).then(() => update(...args))) as never);
    try {
      const { status, data } = await parseResponse<{ error: string }>(
        await CREATE_SUBMISSION(
          buildRequest("POST", "/api/x", {
            token: studentToken,
            body: { content: "late edit", status: "draft" },
          }),
          params()
        )
      );
      expect(status).toBe(409);
      expect(data.error).toContain("Reload and try again");
    } finally {
      spy.mockRestore();
    }
    const saved = await Submission.findById(submission._id);
    expect(saved).toMatchObject({ status: "graded", grade: 80 });
    expect(saved?.content).not.toBe("late edit");
  });

  it("does not grade an answer the student has just replaced", async () => {
    const { teacherToken, studentToken, submission, params } = await setup();
    const save = Submission.prototype.save;
    const spy = jest
      .spyOn(Submission.prototype, "save")
      .mockImplementationOnce(async function (this: InstanceType<typeof Submission>) {
        const response = await CREATE_SUBMISSION(
          buildRequest("POST", "/api/x", {
            token: studentToken,
            body: { content: "new answer", status: "submitted" },
          }),
          params()
        );
        expect(response.status).toBe(200);
        return save.call(this);
      });
    try {
      const response = await GRADE_SUBMISSION(
        buildRequest("PATCH", "/api/x", { token: teacherToken, body: { grade: 80 } }),
        params()
      );
      expect(response.status).toBe(409);
    } finally {
      spy.mockRestore();
    }
    const saved = await Submission.findById(submission._id);
    expect(saved).toMatchObject({ status: "submitted", content: "new answer" });
    expect(saved?.grade).toBeUndefined();
  });

  it("does not return draft answers or results from a converted quiz", async () => {
    const { studentToken, submission, params } = await setup();
    await Submission.updateOne(
      { _id: submission._id },
      {
        status: "draft",
        quizAttempts: [
          {
            attemptNumber: 1,
            draftRevision: 1,
            draft: [{ questionId: "q1", selectedAnswer: 1 }],
            answers: [{ questionId: "q1", selectedAnswer: 1, isCorrect: true, pointsEarned: 1 }],
            score: 0,
            startedAt: new Date(),
          },
        ],
      }
    );

    const { status, data } = await parseResponse<{
      submission: { content: string; quizAttempts: Array<Record<string, unknown>> };
    }>(
      await CREATE_SUBMISSION(
        buildRequest("POST", "/api/x", { token: studentToken, body: { content: "essay" } }),
        params()
      )
    );
    expect(status).toBe(200);
    expect(data.submission.content).toBe("essay");
    expect(Object.keys(data.submission.quizAttempts[0]).sort()).toEqual(
      ["attemptNumber", "score", "startedAt"]
    );
  });
});
