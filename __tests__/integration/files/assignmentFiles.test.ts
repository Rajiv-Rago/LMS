import { mkdir, writeFile, rm } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestAssignment,
  createTestEnrollment,
  resetFixtureCounters,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { AUTHJS_SESSION_COOKIE } from "../../helpers/authjsToken";
import {
  GET,
  POST,
  DELETE,
} from "@/app/api/courses/[id]/assignments/[assignmentId]/files/route";
import { GET as SERVE_FILE } from "@/app/api/files/[...path]/route";
import { Submission } from "@/lib/models";

const SUBMISSIONS_DIR = path.join(process.cwd(), "data", "uploads", "submissions");
const createdPaths: string[] = [];

function buildUploadRequest(
  courseId: string,
  assignmentId: string,
  file: File,
  options: { token?: string; includeCsrf?: boolean; studentId?: string } = {}
): NextRequest {
  const url = new URL(
    `/api/courses/${courseId}/assignments/${assignmentId}/files`,
    "http://localhost:3000"
  );
  if (options.studentId) {
    url.searchParams.set("studentId", options.studentId);
  }

  const formData = new FormData();
  formData.append("files", file);

  const headers = new Headers();
  if (options.includeCsrf !== false) {
    headers.set("X-Requested-With", "XMLHttpRequest");
  }
  if (options.token) {
    headers.set("Cookie", `${AUTHJS_SESSION_COOKIE}=${options.token}`);
  }

  return new NextRequest(url, {
    method: "POST",
    headers,
    body: formData,
  });
}

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
  await clearTestDb();
  resetFixtureCounters();
  while (createdPaths.length > 0) {
    const p = createdPaths.pop()!;
    await rm(p, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await disconnectTestDb();
}, 30000);

describe("/api/courses/[id]/assignments/[assignmentId]/files", () => {
  it("uploads, lists, serves, and deletes a student's own file", async () => {
    const { user: instructor } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({
      role: "user",
    });
    const { course } = await createTestCourse(instructor._id, {
      isPublished: true,
    });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });

    const file = new File(["hello project"], "notes.txt", {
      type: "text/plain",
    });
    const uploadReq = buildUploadRequest(
      course._id.toString(),
      assignment._id.toString(),
      file,
      { token: studentToken }
    );
    const uploadRes = await POST(uploadReq, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    const { status: uploadStatus, data: uploadData } = await parseResponse<{
      files: Array<{ id: string; filename: string; url: string; originalName: string }>;
      totalFiles: number;
    }>(uploadRes);

    expect(uploadStatus).toBe(200);
    expect(uploadData.totalFiles).toBe(1);
    const uploaded = uploadData.files[0];

    const submission = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(submission).not.toBeNull();
    const submissionDir = path.join(SUBMISSIONS_DIR, submission!._id.toString());
    createdPaths.push(submissionDir);

    const diskPath = path.join(submissionDir, uploaded.filename);
    expect(existsSync(diskPath)).toBe(true);
    expect(uploaded.url).toBe(
      `/api/files/submissions/${submission!._id}/${uploaded.filename}`
    );

    // Serve the uploaded file via /api/files
    const segments = uploaded.url.replace(/^\/api\/files\//, "").split("/");
    const serveRes = await SERVE_FILE(
      buildRequest("GET", uploaded.url, { token: studentToken }),
      { params: Promise.resolve({ path: segments }) }
    );
    expect(serveRes.status).toBe(200);
    expect(await serveRes.text()).toBe("hello project");
    expect(serveRes.headers.get("content-disposition")).toMatch(/^attachment;/);

    // List files
    const listRes = await GET(
      buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const { status: listStatus, data: listData } = await parseResponse<{
      files: Array<{ id: string }>;
      totalFiles: number;
    }>(listRes);
    expect(listStatus).toBe(200);
    expect(listData.totalFiles).toBe(1);
    expect(listData.files[0].id).toBe(uploaded.id);

    // Delete file
    const deleteRes = await DELETE(
      buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        { token: studentToken, searchParams: { fileId: uploaded.id } }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(deleteRes.status).toBe(200);
    expect(existsSync(diskPath)).toBe(false);
  });

  it("rejects POST uploads missing the X-Requested-With CSRF header with 403", async () => {
    const { user: instructor } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({
      role: "user",
    });
    const { course } = await createTestCourse(instructor._id, {
      isPublished: true,
    });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });

    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    const req = buildUploadRequest(
      course._id.toString(),
      assignment._id.toString(),
      file,
      { token: studentToken, includeCsrf: false }
    );
    const res = await POST(req, {
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });

    expect(res.status).toBe(403);
  });

  it("blocks cross-course assignment access on GET, POST, and DELETE", async () => {
    const { user: instructorA } = await createTestUser({ role: "user" });
    const { user: instructorB, token: instructorBToken } = await createTestUser({
      role: "user",
    });
    const { user: student, token: studentToken } = await createTestUser({
      role: "user",
    });

    const { course: courseA } = await createTestCourse(instructorA._id, {
      isPublished: true,
    });
    const { course: courseB } = await createTestCourse(instructorB._id, {
      isPublished: true,
    });

    // Student is enrolled in BOTH courses
    await createTestEnrollment(courseA._id, student._id);
    await createTestEnrollment(courseB._id, student._id);

    const { assignment: assignmentA } = await createTestAssignment(courseA._id, {
      assignmentType: "project",
      isPublished: true,
    });

    const submissionA = await Submission.create({
      assignment: assignmentA._id,
      student: student._id,
      status: "draft",
      files: [
        {
          id: "file-a",
          filename: "file-a.txt",
          originalName: "a.txt",
          url: "/api/files/submissions/placeholder/file-a.txt",
          mimeType: "text/plain",
          size: 5,
          uploadedAt: new Date(),
        },
      ],
    });
    const subDir = path.join(SUBMISSIONS_DIR, submissionA._id.toString());
    await mkdir(subDir, { recursive: true });
    createdPaths.push(subDir);
    await writeFile(path.join(subDir, "file-a.txt"), "hello");

    // Editor of Course B tries to read student's files for Course A's assignment using Course B's URL
    const editorCrossGet = await GET(
      buildRequest(
        "GET",
        `/api/courses/${courseB._id}/assignments/${assignmentA._id}/files`,
        {
          token: instructorBToken,
          searchParams: { studentId: student._id.toString() },
        }
      ),
      {
        params: Promise.resolve({
          id: courseB._id.toString(),
          assignmentId: assignmentA._id.toString(),
        }),
      }
    );
    expect(editorCrossGet.status).toBe(404);

    // Enrolled student in Course B calls GET/POST/DELETE with Course B + Assignment A
    const studentCrossGet = await GET(
      buildRequest(
        "GET",
        `/api/courses/${courseB._id}/assignments/${assignmentA._id}/files`,
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: courseB._id.toString(),
          assignmentId: assignmentA._id.toString(),
        }),
      }
    );
    expect(studentCrossGet.status).toBe(404);

    const studentCrossPost = await POST(
      buildUploadRequest(
        courseB._id.toString(),
        assignmentA._id.toString(),
        new File(["hi"], "hi.txt", { type: "text/plain" }),
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: courseB._id.toString(),
          assignmentId: assignmentA._id.toString(),
        }),
      }
    );
    expect(studentCrossPost.status).toBe(404);

    const studentCrossDelete = await DELETE(
      buildRequest(
        "DELETE",
        `/api/courses/${courseB._id}/assignments/${assignmentA._id}/files`,
        { token: studentToken, searchParams: { fileId: "file-a" } }
      ),
      {
        params: Promise.resolve({
          id: courseB._id.toString(),
          assignmentId: assignmentA._id.toString(),
        }),
      }
    );
    expect(studentCrossDelete.status).toBe(404);
    expect(existsSync(path.join(subDir, "file-a.txt"))).toBe(true);
  });

  it("blocks non-editors from unpublished assignments while allowing course editors to view", async () => {
    const { user: instructor, token: instructorToken } = await createTestUser({
      role: "user",
    });
    const { user: student, token: studentToken } = await createTestUser({
      role: "user",
    });
    const { course } = await createTestCourse(instructor._id, {
      isPublished: true,
    });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: false,
    });

    const studentGet = await GET(
      buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(studentGet.status).toBe(404);

    const studentPost = await POST(
      buildUploadRequest(
        course._id.toString(),
        assignment._id.toString(),
        new File(["draft"], "draft.txt", { type: "text/plain" }),
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(studentPost.status).toBe(404);

    const studentDelete = await DELETE(
      buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        { token: studentToken, searchParams: { fileId: "any-id" } }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(studentDelete.status).toBe(404);

    const editorGet = await GET(
      buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        {
          token: instructorToken,
          searchParams: { studentId: student._id.toString() },
        }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(editorGet.status).toBe(200);
  });

  it("ensures a student can only list or delete their own submission files", async () => {
    const { user: instructor, token: instructorToken } = await createTestUser({
      role: "user",
    });
    const { user: owner } = await createTestUser({ role: "user" });
    const { user: classmate, token: classmateToken } = await createTestUser({
      role: "user",
    });
    const { course } = await createTestCourse(instructor._id, {
      isPublished: true,
    });
    await createTestEnrollment(course._id, owner._id);
    await createTestEnrollment(course._id, classmate._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });

    const ownerSubmission = await Submission.create({
      assignment: assignment._id,
      student: owner._id,
      status: "draft",
      files: [
        {
          id: "owner-file-1",
          filename: "owner-file-1.txt",
          originalName: "mine.txt",
          url: "/api/files/submissions/placeholder/owner-file-1.txt",
          mimeType: "text/plain",
          size: 4,
          uploadedAt: new Date(),
        },
      ],
    });
    const ownerDir = path.join(SUBMISSIONS_DIR, ownerSubmission._id.toString());
    await mkdir(ownerDir, { recursive: true });
    createdPaths.push(ownerDir);
    const ownerFilePath = path.join(ownerDir, "owner-file-1.txt");
    await writeFile(ownerFilePath, "mine");

    // Classmate tries to list owner's files
    const classmateGet = await GET(
      buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        {
          token: classmateToken,
          searchParams: { studentId: owner._id.toString() },
        }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(classmateGet.status).toBe(403);

    // Classmate tries to delete owner's file via studentId
    const classmateDeleteWithParam = await DELETE(
      buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        {
          token: classmateToken,
          searchParams: {
            fileId: "owner-file-1",
            studentId: owner._id.toString(),
          },
        }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(classmateDeleteWithParam.status).toBe(403);

    // Classmate tries to delete owner's file without studentId
    const classmateDeleteNoParam = await DELETE(
      buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        {
          token: classmateToken,
          searchParams: { fileId: "owner-file-1" },
        }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(classmateDeleteNoParam.status).toBe(404);
    expect(existsSync(ownerFilePath)).toBe(true);

    // Course editor CAN list owner's files
    const editorGet = await GET(
      buildRequest(
        "GET",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        {
          token: instructorToken,
          searchParams: { studentId: owner._id.toString() },
        }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const { status: editorStatus, data: editorData } = await parseResponse<{
      totalFiles: number;
    }>(editorGet);
    expect(editorStatus).toBe(200);
    expect(editorData.totalFiles).toBe(1);
  });

  it("refuses to unlink files outside the submission directory when a stored filename is unsafe", async () => {
    const { user: instructor } = await createTestUser({ role: "user" });
    const { user: student, token: studentToken } = await createTestUser({
      role: "user",
    });
    const { course } = await createTestCourse(instructor._id, {
      isPublished: true,
    });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });

    await mkdir(SUBMISSIONS_DIR, { recursive: true });
    const victimFile = path.join(SUBMISSIONS_DIR, "victim-do-not-delete.txt");
    await writeFile(victimFile, "precious");
    createdPaths.push(victimFile);

    await Submission.create({
      assignment: assignment._id,
      student: student._id,
      status: "draft",
      files: [
        {
          id: "evil-file-id",
          filename: "../victim-do-not-delete.txt",
          originalName: "evil.txt",
          url: "/api/files/submissions/x/../victim-do-not-delete.txt",
          mimeType: "text/plain",
          size: 8,
          uploadedAt: new Date(),
        },
      ],
    });

    const deleteRes = await DELETE(
      buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        { token: studentToken, searchParams: { fileId: "evil-file-id" } }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );

    expect(deleteRes.status).toBe(404);
    expect(existsSync(victimFile)).toBe(true);
  });
});
