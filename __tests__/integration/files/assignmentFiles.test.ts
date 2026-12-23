import { mkdir, writeFile, rm, readdir } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import {
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";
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
import { DELETE as DELETE_ASSIGNMENT } from "@/app/api/courses/[id]/assignments/[assignmentId]/route";
import { POST as SUBMIT_ASSIGNMENT } from "@/app/api/courses/[id]/assignments/[assignmentId]/submissions/route";
import { GET as SERVE_FILE } from "@/app/api/files/[...path]/route";
import { Assignment, Submission } from "@/lib/models";
import {
  resetStorage,
  setStorageForTesting,
  type FileStorage,
} from "@/lib/storage";
import { S3FileStorage } from "@/lib/storage/s3";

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
  jest.restoreAllMocks();
  resetStorage();
  // Remove whatever the test stored, including when it failed part-way
  const submissions = await Submission.find({}, { _id: 1 })
    .setOptions({ includeSoftDeleted: true })
    .lean();
  for (const { _id } of submissions) {
    await rm(path.join(SUBMISSIONS_DIR, _id.toString()), {
      recursive: true,
      force: true,
    });
  }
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

  it("uploads, downloads, and deletes via S3FileStorage with a mocked S3 client without writing to local disk", async () => {
    const s3Objects = new Map<string, Buffer>();
    const send = jest.fn(async (command: unknown) => {
      if (command instanceof PutObjectCommand) {
        s3Objects.set(command.input.Key!, Buffer.from(command.input.Body as Buffer));
        return {};
      }
      if (command instanceof GetObjectCommand) {
        const body = s3Objects.get(command.input.Key!);
        if (!body) {
          const err = new Error("NoSuchKey");
          err.name = "NoSuchKey";
          throw err;
        }
        return {
          Body: { transformToByteArray: async () => new Uint8Array(body) },
        };
      }
      if (command instanceof DeleteObjectCommand) {
        s3Objects.delete(command.input.Key!);
        return {};
      }
      if (command instanceof ListObjectsV2Command) {
        const prefix = command.input.Prefix ?? "";
        const keys = Array.from(s3Objects.keys()).filter((k) => k.startsWith(prefix));
        return { Contents: keys.map((Key) => ({ Key })), IsTruncated: false };
      }
      if (command instanceof DeleteObjectsCommand) {
        for (const obj of command.input.Delete?.Objects ?? []) {
          if (obj.Key) s3Objects.delete(obj.Key);
        }
        return { Errors: [] };
      }
      throw new Error("Unexpected S3 command");
    });

    setStorageForTesting(new S3FileStorage({ bucket: "test-bucket", client: { send } }));

    const { user: instructor } = await createTestUser();
    const { user: student, token: studentToken } = await createTestUser();
    const { course } = await createTestCourse(instructor._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });

    const uploadRes = await POST(
      buildUploadRequest(
        course._id.toString(),
        assignment._id.toString(),
        new File(["s3 payload"], "report.txt", { type: "text/plain" }),
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const { status: uploadStatus, data: uploadData } = await parseResponse<{
      files: Array<{ id: string; filename: string; url: string }>;
      totalFiles: number;
    }>(uploadRes);
    expect(uploadStatus).toBe(200);
    expect(uploadData.totalFiles).toBe(1);

    const submission = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    const uploaded = uploadData.files[0];
    const key = `submissions/${submission!._id}/${uploaded.filename}`;

    expect(s3Objects.has(key)).toBe(true);
    expect(existsSync(path.join(SUBMISSIONS_DIR, submission!._id.toString()))).toBe(false);

    // Download via /api/files keeps stored URL format and safe headers
    const segments = uploaded.url.replace(/^\/api\/files\//, "").split("/");
    const serveRes = await SERVE_FILE(
      buildRequest("GET", uploaded.url, { token: studentToken }),
      { params: Promise.resolve({ path: segments }) }
    );
    expect(serveRes.status).toBe(200);
    expect(await serveRes.text()).toBe("s3 payload");
    expect(serveRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(serveRes.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(serveRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(serveRes.headers.get("cache-control")).toBe("private, no-store");

    // Delete removes from DB and S3
    const delRes = await DELETE(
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
    expect(delRes.status).toBe(200);
    expect(s3Objects.has(key)).toBe(false);
  });

  it("rejects uploads in serverless production when STORAGE_PROVIDER is local", async () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origVercel = process.env.VERCEL;
    const origProvider = process.env.STORAGE_PROVIDER;
    try {
      const { user: instructor } = await createTestUser();
      const { user: student, token: studentToken } = await createTestUser();
      const { course } = await createTestCourse(instructor._id, { isPublished: true });
      await createTestEnrollment(course._id, student._id);
      const { assignment } = await createTestAssignment(course._id, {
        assignmentType: "project",
        isPublished: true,
      });

      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.VERCEL = "1";
      process.env.STORAGE_PROVIDER = "local";
      resetStorage();

      const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

      const res = await POST(
        buildUploadRequest(
          course._id.toString(),
          assignment._id.toString(),
          new File(["cannot persist"], "notes.txt", { type: "text/plain" }),
          { token: studentToken }
        ),
        {
          params: Promise.resolve({
            id: course._id.toString(),
            assignmentId: assignment._id.toString(),
          }),
        }
      );

      const { status, data } = await parseResponse<{ error: string }>(res);
      expect(status).toBe(503);
      expect(data.error).toMatch(/STORAGE_PROVIDER=s3/);
      expect(errorSpy).toHaveBeenCalled();

      // No empty draft submission should have been created
      const sub = await Submission.findOne({
        assignment: assignment._id,
        student: student._id,
      });
      expect(sub).toBeNull();
    } finally {
      (process.env as Record<string, string | undefined>).NODE_ENV = origNodeEnv;
      if (origVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = origVercel;
      if (origProvider === undefined) delete process.env.STORAGE_PROVIDER;
      else process.env.STORAGE_PROVIDER = origProvider;
      resetStorage();
    }
  });

  it("enforces maxFiles under simultaneous uploads from a cold start and removes rejected stored files", async () => {
    const { user: instructor } = await createTestUser();
    const { user: student, token: studentToken } = await createTestUser();
    const { course } = await createTestCourse(instructor._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);

    const assignment = await Assignment.create({
      title: "Limited Project",
      description: "Max 3 files",
      course: course._id,
      dueDate: new Date(Date.now() + 86400000),
      points: 100,
      assignmentType: "project",
      isPublished: true,
      projectSettings: {
        maxFiles: 3,
        maxFileSize: 5 * 1024 * 1024,
        allowedFileTypes: [],
      },
    });

    // Fire 6 simultaneous uploads when no submission document exists yet
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        POST(
          buildUploadRequest(
            course._id.toString(),
            assignment._id.toString(),
            new File([`file content ${i}`], `file-${i}.txt`, { type: "text/plain" }),
            { token: studentToken }
          ),
          {
            params: Promise.resolve({
              id: course._id.toString(),
              assignmentId: assignment._id.toString(),
            }),
          }
        )
      )
    );

    const parsed = await Promise.all(responses.map((r) => parseResponse(r)));
    const okCount = parsed.filter((p) => p.status === 200).length;
    const rejectedCount = parsed.filter((p) => p.status === 400).length;

    expect(okCount).toBe(3);
    expect(rejectedCount).toBe(3);

    const submission = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(submission).not.toBeNull();
    expect(submission!.files).toHaveLength(3);

    const submissionDir = path.join(SUBMISSIONS_DIR, submission!._id.toString());
    createdPaths.push(submissionDir);

    // Disk must contain ONLY the 3 accepted files; rejected uploads were cleaned up
    const filesOnDisk = await readdir(submissionDir);
    expect(filesOnDisk.sort()).toEqual(
      submission!.files!.map((f) => f.filename).sort()
    );
  });

  it("removes stored files when the conditional DB update fails or does not apply due to concurrent submit", async () => {
    const { user: instructor } = await createTestUser();
    const { user: student, token: studentToken } = await createTestUser();
    const { course } = await createTestCourse(instructor._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });

    const submission = await Submission.create({
      assignment: assignment._id,
      student: student._id,
      status: "draft",
      files: [],
    });

    const stored = new Map<string, Buffer>();
    const deleteCalls: string[] = [];

    // Case 1: submission becomes "submitted" while upload is writing to storage
    const racingStorage: FileStorage = {
      async upload(buf, key) {
        stored.set(key, buf);
        await Submission.updateOne(
          { _id: submission._id },
          { $set: { status: "submitted", submittedAt: new Date() } }
        );
        return key;
      },
      async download(key) {
        return stored.get(key) ?? null;
      },
      async delete(key) {
        deleteCalls.push(key);
        stored.delete(key);
      },
      async deletePrefix() {},
    };
    setStorageForTesting(racingStorage);

    const racedRes = await POST(
      buildUploadRequest(
        course._id.toString(),
        assignment._id.toString(),
        new File(["late upload"], "late.txt", { type: "text/plain" }),
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const raced = await parseResponse<{ error: string }>(racedRes);
    expect(raced.status).toBe(400);
    expect(raced.data.error).toMatch(/submitted/i);
    expect(deleteCalls).toHaveLength(1);
    expect(stored.size).toBe(0);

    const afterRace = await Submission.findById(submission._id);
    expect(afterRace?.files).toHaveLength(0);

    // Case 2: DB update throws an error -> stored file must still be cleaned up
    await Submission.updateOne({ _id: submission._id }, { $set: { status: "draft" } });
    deleteCalls.length = 0;
    const errorStorage: FileStorage = {
      async upload(buf, key) {
        stored.set(key, buf);
        return key;
      },
      async download(key) {
        return stored.get(key) ?? null;
      },
      async delete(key) {
        deleteCalls.push(key);
        stored.delete(key);
      },
      async deletePrefix() {},
    };
    setStorageForTesting(errorStorage);

    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    jest
      .spyOn(Submission, "findOneAndUpdate")
      .mockRejectedValueOnce(new Error("Simulated DB failure"));

    const dbFailRes = await POST(
      buildUploadRequest(
        course._id.toString(),
        assignment._id.toString(),
        new File(["db fail"], "fail.txt", { type: "text/plain" }),
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(dbFailRes.status).toBe(500);
    expect(deleteCalls).toHaveLength(1);
    expect(stored.size).toBe(0);
    expect(errorSpy).toHaveBeenCalled();
  });

  it("removes DB record first on delete and logs storage failures without leaving a dangling record", async () => {
    const { user: instructor } = await createTestUser();
    const { user: student, token: studentToken } = await createTestUser();
    const { course } = await createTestCourse(instructor._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });

    const submission = await Submission.create({
      assignment: assignment._id,
      student: student._id,
      status: "draft",
      files: [
        {
          id: "file-del-1",
          filename: "file-del-1.txt",
          originalName: "doc.txt",
          url: "/api/files/submissions/placeholder/file-del-1.txt",
          mimeType: "text/plain",
          size: 4,
          uploadedAt: new Date(),
        },
      ],
    });

    let dbFilesCountDuringStorageDelete = -1;
    const failingDeleteStorage: FileStorage = {
      upload: jest.fn(),
      download: jest.fn(),
      delete: jest.fn(async () => {
        // Verify DB record was ALREADY removed before storage.delete ran
        const current = await Submission.findById(submission._id).lean();
        dbFilesCountDuringStorageDelete = current?.files?.length ?? -1;
        throw new Error("S3 DeleteObject failed");
      }),
      deletePrefix: jest.fn(),
    };
    setStorageForTesting(failingDeleteStorage);

    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const res = await DELETE(
      buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        { token: studentToken, searchParams: { fileId: "file-del-1" } }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );

    const { status, data } = await parseResponse<{ totalFiles: number }>(res);
    expect(status).toBe(200);
    expect(data.totalFiles).toBe(0);
    expect(dbFilesCountDuringStorageDelete).toBe(0);
    expect(errorSpy).toHaveBeenCalled();

    const updated = await Submission.findById(submission._id);
    expect(updated?.files).toHaveLength(0);
  });

  it("allows first draft submission, transitions to submitted, and locks file add/delete once submitted", async () => {
    const { user: instructor } = await createTestUser();
    const { user: student, token: studentToken } = await createTestUser();
    const { course } = await createTestCourse(instructor._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });

    // 1. First upload with no existing submission creates a draft submission
    const firstUploadRes = await POST(
      buildUploadRequest(
        course._id.toString(),
        assignment._id.toString(),
        new File(["v1"], "project.txt", { type: "text/plain" }),
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const firstUpload = await parseResponse<{
      files: Array<{ id: string; filename: string }>;
    }>(firstUploadRes);
    expect(firstUpload.status).toBe(200);
    const uploadedFile = firstUpload.data.files[0];

    const draftSub = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    expect(draftSub?.status).toBe("draft");
    const subDir = path.join(SUBMISSIONS_DIR, draftSub!._id.toString());
    createdPaths.push(subDir);

    // 2. Submit the project (draft -> submitted)
    const submitRes = await SUBMIT_ASSIGNMENT(
      buildRequest(
        "POST",
        `/api/courses/${course._id}/assignments/${assignment._id}/submissions`,
        { token: studentToken, body: { status: "submitted" } }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    const submitParsed = await parseResponse<{ submission: { status: string } }>(
      submitRes
    );
    expect(submitParsed.status).toBe(200);
    expect(submitParsed.data.submission.status).toBe("submitted");

    // 3. Adding another file after submit is rejected
    const blockedUploadRes = await POST(
      buildUploadRequest(
        course._id.toString(),
        assignment._id.toString(),
        new File(["v2"], "extra.txt", { type: "text/plain" }),
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(blockedUploadRes.status).toBe(400);

    // 4. Deleting the existing file after submit is rejected and file remains on disk
    const blockedDeleteRes = await DELETE(
      buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}/files`,
        { token: studentToken, searchParams: { fileId: uploadedFile.id } }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(blockedDeleteRes.status).toBe(400);
    expect(existsSync(path.join(subDir, uploadedFile.filename))).toBe(true);
  });

  it("removes stored submission files when deleting an assignment and retains DB records if storage cleanup fails", async () => {
    const { user: instructor, token: instructorToken } = await createTestUser();
    const { user: student, token: studentToken } = await createTestUser();
    const { course } = await createTestCourse(instructor._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });

    const uploadRes = await POST(
      buildUploadRequest(
        course._id.toString(),
        assignment._id.toString(),
        new File(["assignment artifact"], "artifact.txt", { type: "text/plain" }),
        { token: studentToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(uploadRes.status).toBe(200);

    const submission = await Submission.findOne({
      assignment: assignment._id,
      student: student._id,
    });
    const subDir = path.join(SUBMISSIONS_DIR, submission!._id.toString());
    createdPaths.push(subDir);
    expect(existsSync(subDir)).toBe(true);

    // First simulate a storage failure during assignment deletion -> DB records kept for retry
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    setStorageForTesting({
      upload: jest.fn(),
      download: jest.fn(),
      delete: jest.fn(),
      deletePrefix: jest.fn().mockRejectedValue(new Error("Storage outage")),
    });

    const failedDeleteRes = await DELETE_ASSIGNMENT(
      buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        { token: instructorToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(failedDeleteRes.status).toBe(500);
    expect(errorSpy).toHaveBeenCalled();
    expect(await Assignment.findById(assignment._id)).not.toBeNull();
    expect(await Submission.findById(submission!._id)).not.toBeNull();

    // Retry with working local storage -> removes both files on disk and DB records
    resetStorage();
    const deleteRes = await DELETE_ASSIGNMENT(
      buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        { token: instructorToken }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );
    expect(deleteRes.status).toBe(200);
    expect(existsSync(subDir)).toBe(false);
    expect(await Assignment.findById(assignment._id)).toBeNull();
    expect(await Submission.findById(submission!._id)).toBeNull();
  });

  async function setupProject() {
    const { user: instructor, token: instructorToken } = await createTestUser();
    const { user: student, token: studentToken } = await createTestUser();
    const { course } = await createTestCourse(instructor._id, { isPublished: true });
    await createTestEnrollment(course._id, student._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });
    const params = () => ({
      params: Promise.resolve({
        id: course._id.toString(),
        assignmentId: assignment._id.toString(),
      }),
    });
    return { course, assignment, student, studentToken, instructorToken, params };
  }

  it("does not let a student reopen a submitted project to unlock its files", async () => {
    const { course, assignment, student, studentToken, params } = await setupProject();
    await Submission.create({
      assignment: assignment._id,
      student: student._id,
      status: "submitted",
      submittedAt: new Date(),
    });
    const url = `/api/courses/${course._id}/assignments/${assignment._id}/submissions`;

    const reopen = await SUBMIT_ASSIGNMENT(
      buildRequest("POST", url, { token: studentToken, body: { status: "draft" } }),
      params()
    );

    expect(reopen.status).toBe(400);
    const after = await Submission.findOne({ assignment: assignment._id });
    expect(after?.status).toBe("submitted");
  });

  it("removes every stored file, including a partly stored one, when a storage write fails", async () => {
    const { course, assignment, studentToken } = await setupProject();
    const stored = new Set<string>();
    setStorageForTesting({
      async upload(_buf, key) {
        stored.add(key);
        if (stored.size === 2) throw new Error("Connection reset after write");
        return key;
      },
      download: jest.fn(),
      async delete(key) {
        stored.delete(key);
      },
      deletePrefix: jest.fn(),
    });
    jest.spyOn(console, "error").mockImplementation(() => {});

    const form = new FormData();
    form.append("files", new File(["one"], "one.txt", { type: "text/plain" }));
    form.append("files", new File(["two"], "two.txt", { type: "text/plain" }));
    const res = await POST(
      new NextRequest(
        new URL(
          `/api/courses/${course._id}/assignments/${assignment._id}/files`,
          "http://localhost:3000"
        ),
        {
          method: "POST",
          headers: {
            "X-Requested-With": "XMLHttpRequest",
            Cookie: `${AUTHJS_SESSION_COOKIE}=${studentToken}`,
          },
          body: form,
        }
      ),
      {
        params: Promise.resolve({
          id: course._id.toString(),
          assignmentId: assignment._id.toString(),
        }),
      }
    );

    expect(res.status).toBe(500);
    expect(stored.size).toBe(0);
    const submission = await Submission.findOne({ assignment: assignment._id });
    expect(submission?.files).toHaveLength(0);
  });

  it("sweeps storage again after deleting an assignment to catch late uploads", async () => {
    const { assignment, student, instructorToken, course, params } = await setupProject();
    const submission = await Submission.create({
      assignment: assignment._id,
      student: student._id,
    });
    const deletePrefix = jest.fn().mockResolvedValue(undefined);
    setStorageForTesting({
      upload: jest.fn(),
      download: jest.fn(),
      delete: jest.fn(),
      deletePrefix,
    });

    const res = await DELETE_ASSIGNMENT(
      buildRequest(
        "DELETE",
        `/api/courses/${course._id}/assignments/${assignment._id}`,
        { token: instructorToken }
      ),
      params()
    );

    expect(res.status).toBe(200);
    expect(deletePrefix.mock.calls).toEqual([
      [`submissions/${submission._id}`],
      [`submissions/${submission._id}`],
    ]);
  });
});
