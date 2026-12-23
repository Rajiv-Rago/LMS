import { mkdir, writeFile, rm } from "fs/promises";
import path from "path";
import mongoose from "mongoose";
import {
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { connectTestDb, clearTestDb, disconnectTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestAssignment,
  createTestEnrollment,
  resetFixtureCounters,
} from "../../helpers/fixtures";
import { buildRequest } from "../../helpers/api";
import { GET } from "@/app/api/files/[...path]/route";
import { Assignment, Course, Submission, User } from "@/lib/models";
import { resetStorage, setStorageForTesting } from "@/lib/storage";
import { S3FileStorage } from "@/lib/storage/s3";

const SUBMISSIONS_DIR = path.join(process.cwd(), "data", "uploads", "submissions");
const createdPaths: string[] = [];

async function writeSubmissionFile(
  submissionId: string,
  filename: string,
  content: string | Buffer
): Promise<string> {
  const dir = path.join(SUBMISSIONS_DIR, submissionId);
  await mkdir(dir, { recursive: true });
  createdPaths.push(dir);
  const filePath = path.join(dir, filename);
  await writeFile(filePath, content);
  return filePath;
}

function makeFileRequest(segments: string[], token?: string) {
  const urlPath = `/api/files/${segments.join("/")}`;
  return buildRequest("GET", urlPath, { token });
}

beforeAll(async () => {
  await connectTestDb();
}, 30000);

afterEach(async () => {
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

describe("GET /api/files/[...path] access control and download hardening", () => {
  async function setupSubmissionFixture(options?: {
    filename?: string;
    originalName?: string;
    content?: string;
    mimeType?: string;
  }) {
    const filename = options?.filename ?? "file-uuid-1.txt";
    const originalName = options?.originalName ?? "report.txt";
    const content = options?.content ?? "Secret submission body";
    const mimeType = options?.mimeType ?? "text/plain";

    const { user: instructor, token: instructorToken } = await createTestUser({
      role: "user",
    });
    const { user: courseOwner, token: courseOwnerToken } = await createTestUser({
      role: "user",
    });
    const { token: adminToken } = await createTestUser({
      role: "admin",
    });
    const { user: ownerStudent, token: ownerToken } = await createTestUser({
      role: "user",
    });
    const { user: classmate, token: classmateToken } = await createTestUser({
      role: "user",
    });
    const { token: otherStudentToken } = await createTestUser({
      role: "user",
    });
    const { user: otherInstructor, token: otherInstructorToken } =
      await createTestUser({ role: "user" });

    const { course } = await createTestCourse(instructor._id, {
      isPublished: true,
      owner: courseOwner._id,
    });
    await createTestCourse(otherInstructor._id, { isPublished: true });

    await createTestEnrollment(course._id, ownerStudent._id);
    await createTestEnrollment(course._id, classmate._id);

    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });

    const submission = await Submission.create({
      assignment: assignment._id,
      student: ownerStudent._id,
      status: "draft",
      files: [],
    });

    const storedUrl = `/api/files/submissions/${submission._id}/${filename}`;
    submission.files = [
      {
        id: "file-id-1",
        filename,
        originalName,
        url: storedUrl,
        mimeType,
        size: Buffer.byteLength(content),
        uploadedAt: new Date(),
      },
    ];
    await submission.save();

    await writeSubmissionFile(submission._id.toString(), filename, content);

    return {
      course,
      assignment,
      submission,
      filename,
      originalName,
      content,
      storedUrl,
      tokens: {
        instructor: instructorToken,
        courseOwner: courseOwnerToken,
        admin: adminToken,
        owner: ownerToken,
        classmate: classmateToken,
        otherStudent: otherStudentToken,
        otherInstructor: otherInstructorToken,
      },
    };
  }

  it("returns 401 for signed-out users", async () => {
    const { submission, filename } = await setupSubmissionFixture();

    const response = await GET(
      makeFileRequest(["submissions", submission._id.toString(), filename]),
      {
        params: Promise.resolve({
          path: ["submissions", submission._id.toString(), filename],
        }),
      }
    );

    expect(response.status).toBe(401);
  });

  it("allows the submission owner and serves safe download headers for stored URLs", async () => {
    const { submission, filename, originalName, content, storedUrl, tokens } =
      await setupSubmissionFixture();

    // Verify URL format already stored in Submission.files resolves directly
    const segments = storedUrl.replace(/^\/api\/files\//, "").split("/");
    expect(segments).toEqual(["submissions", submission._id.toString(), filename]);

    const response = await GET(makeFileRequest(segments, tokens.owner), {
      params: Promise.resolve({ path: segments }),
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(content);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(response.headers.get("content-disposition")).toContain(originalName);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("allows course editors (instructor, course owner, admin)", async () => {
    const { submission, filename, content, tokens } = await setupSubmissionFixture();
    const segments = ["submissions", submission._id.toString(), filename];

    for (const token of [tokens.instructor, tokens.courseOwner, tokens.admin]) {
      const response = await GET(makeFileRequest(segments, token), {
        params: Promise.resolve({ path: segments }),
      });

      expect(response.status).toBe(200);
      expect(await response.text()).toBe(content);
      expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
    }
  });

  it("returns 404 for an enrolled classmate, another student, and an editor of a different course", async () => {
    const { submission, filename, tokens } = await setupSubmissionFixture();
    const segments = ["submissions", submission._id.toString(), filename];

    for (const token of [
      tokens.classmate,
      tokens.otherStudent,
      tokens.otherInstructor,
    ]) {
      const response = await GET(makeFileRequest(segments, token), {
        params: Promise.resolve({ path: segments }),
      });

      expect(response.status).toBe(404);
    }
  });

  it("returns 404 for an unknown filename even if the file exists on disk", async () => {
    const { submission, tokens } = await setupSubmissionFixture();
    const unrecordedFilename = "unrecorded-on-disk.txt";
    await writeSubmissionFile(
      submission._id.toString(),
      unrecordedFilename,
      "untracked content"
    );

    const segments = ["submissions", submission._id.toString(), unrecordedFilename];

    for (const token of [tokens.owner, tokens.instructor]) {
      const response = await GET(makeFileRequest(segments, token), {
        params: Promise.resolve({ path: segments }),
      });

      expect(response.status).toBe(404);
    }
  });

  it("blocks path traversal, disallowed prefixes, and invalid ObjectIds with 404", async () => {
    const { submission, tokens } = await setupSubmissionFixture();
    const decoyOutside = path.join(SUBMISSIONS_DIR, "outside-secret.txt");
    await mkdir(SUBMISSIONS_DIR, { recursive: true });
    await writeFile(decoyOutside, "do not serve");
    createdPaths.push(decoyOutside);

    const badPaths: string[][] = [
      ["submissions", submission._id.toString(), "../outside-secret.txt"],
      ["submissions", submission._id.toString(), "..", "outside-secret.txt"],
      ["submissions", submission._id.toString(), ".."],
      ["submissions", "..", "outside-secret.txt"],
      ["..", "package.json"],
      ["avatars", submission._id.toString(), "pic.png"],
      ["submissions", "not-an-object-id", "file.txt"],
      ["submissions", new mongoose.Types.ObjectId().toString(), "missing.txt"],
    ];

    for (const segments of badPaths) {
      const response = await GET(makeFileRequest(segments, tokens.admin), {
        params: Promise.resolve({ path: segments }),
      });
      expect(response.status).toBe(404);
    }
  });

  it("serves HTML files as safe attachment downloads with application/octet-stream", async () => {
    const htmlPayload = "<!doctype html><script>alert('xss')</script>";
    const { submission, filename, tokens } = await setupSubmissionFixture({
      filename: "payload-uuid.html",
      originalName: "index.html",
      content: htmlPayload,
      mimeType: "text/html",
    });

    const segments = ["submissions", submission._id.toString(), filename];
    const response = await GET(makeFileRequest(segments, tokens.owner), {
      params: Promise.resolve({ path: segments }),
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(htmlPayload);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-type")).not.toContain("text/html");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(response.headers.get("content-disposition")).not.toMatch(/^inline/i);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it("returns 404 when the submission, assignment, or course is soft-deleted", async () => {
    const f1 = await setupSubmissionFixture();
    await Submission.updateOne(
      { _id: f1.submission._id },
      { $set: { deletedAt: new Date() } }
    );
    const res1 = await GET(
      makeFileRequest(["submissions", f1.submission._id.toString(), f1.filename], f1.tokens.owner),
      {
        params: Promise.resolve({
          path: ["submissions", f1.submission._id.toString(), f1.filename],
        }),
      }
    );
    expect(res1.status).toBe(404);

    const f2 = await setupSubmissionFixture();
    await Assignment.updateOne(
      { _id: f2.assignment._id },
      { $set: { deletedAt: new Date() } }
    );
    const res2 = await GET(
      makeFileRequest(["submissions", f2.submission._id.toString(), f2.filename], f2.tokens.instructor),
      {
        params: Promise.resolve({
          path: ["submissions", f2.submission._id.toString(), f2.filename],
        }),
      }
    );
    expect(res2.status).toBe(404);

    const f3 = await setupSubmissionFixture();
    await Course.updateOne(
      { _id: f3.course._id },
      { $set: { deletedAt: new Date() } }
    );
    const res3 = await GET(
      makeFileRequest(["submissions", f3.submission._id.toString(), f3.filename], f3.tokens.admin),
      {
        params: Promise.resolve({
          path: ["submissions", f3.submission._id.toString(), f3.filename],
        }),
      }
    );
    expect(res3.status).toBe(404);
  });

  it("allows an instructor to download a deleted student's submission file", async () => {
    const { submission, filename, content, tokens } = await setupSubmissionFixture();
    await User.updateOne(
      { _id: submission.student },
      { $set: { deletedAt: new Date() } }
    );

    const segments = ["submissions", submission._id.toString(), filename];
    const response = await GET(makeFileRequest(segments, tokens.instructor), {
      params: Promise.resolve({ path: segments }),
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(content);
    expect(response.headers.get("content-type")).toBe("application/octet-stream");
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
  });

  it("serves files from S3 through lib/storage with permission checks and safe headers (never public URLs)", async () => {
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
      throw new Error("Unexpected S3 command");
    });

    const s3Storage = new S3FileStorage({ bucket: "private-bucket", client: { send } });
    setStorageForTesting(s3Storage);

    const { user: instructor, token: instructorToken } = await createTestUser();
    const { user: owner, token: ownerToken } = await createTestUser();
    const { user: classmate, token: classmateToken } = await createTestUser();
    const { course } = await createTestCourse(instructor._id, { isPublished: true });
    await createTestEnrollment(course._id, owner._id);
    await createTestEnrollment(course._id, classmate._id);
    const { assignment } = await createTestAssignment(course._id, {
      assignmentType: "project",
      isPublished: true,
    });

    const filename = "s3-doc.html";
    const submission = await Submission.create({
      assignment: assignment._id,
      student: owner._id,
      status: "submitted",
      files: [],
    });
    const key = `submissions/${submission._id}/${filename}`;
    await s3Storage.upload(Buffer.from("<script>alert(1)</script>"), key, "text/html");
    submission.files = [
      {
        id: "s3-f1",
        filename,
        originalName: "report.html",
        url: `/api/files/${key}`,
        mimeType: "text/html",
        size: 25,
        uploadedAt: new Date(),
      },
    ];
    await submission.save();

    const segments = ["submissions", submission._id.toString(), filename];

    // Owner and instructor succeed with safe headers (not a redirect or signed URL)
    for (const token of [ownerToken, instructorToken]) {
      const res = await GET(makeFileRequest(segments, token), {
        params: Promise.resolve({ path: segments }),
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("<script>alert(1)</script>");
      expect(res.headers.get("location")).toBeNull();
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    }

    // Classmate is denied with 404
    const denied = await GET(makeFileRequest(segments, classmateToken), {
      params: Promise.resolve({ path: segments }),
    });
    expect(denied.status).toBe(404);
  });
});
