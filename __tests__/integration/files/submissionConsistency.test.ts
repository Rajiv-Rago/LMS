/**
 * Stored files and their records must stay in step when things fail or overlap.
 * Runs on a replica set so that a failed transaction really rolls back.
 */
import { readdir, rm } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { NextRequest } from "next/server";
import { clearTestDb } from "../../helpers/db";
import {
  createTestUser,
  createTestCourse,
  createTestEnrollment,
  createTestAssignment,
  resetFixtureCounters,
} from "../../helpers/fixtures";
import { buildRequest, parseResponse } from "../../helpers/api";
import { AUTHJS_SESSION_COOKIE } from "../../helpers/authjsToken";
import { POST as UPLOAD } from "@/app/api/courses/[id]/assignments/[assignmentId]/files/route";
import { DELETE as DELETE_ASSIGNMENT } from "@/app/api/courses/[id]/assignments/[assignmentId]/route";
import { Assignment, Submission } from "@/lib/models";
import { resetStorage, setStorageForTesting } from "@/lib/storage";
import { LocalFileStorage } from "@/lib/storage/local";

const SUBMISSIONS_DIR = path.join(process.cwd(), "data", "uploads", "submissions");
const touched = new Set<string>();
let replSet: MongoMemoryReplSet;

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ["--nounixsocket"] }],
  });
  await mongoose.connect(replSet.getUri());
  // lib/db.ts holds a reference to this object, so change it in place
  if (!global._mongoose) global._mongoose = { conn: null, promise: null };
  global._mongoose.conn = mongoose;
  global._mongoose.promise = Promise.resolve(mongoose);
  // Collections and indexes cannot be created from inside a transaction
  await Promise.all(Object.values(mongoose.models).map((model) => model.init()));
}, 60000);

afterEach(async () => {
  jest.restoreAllMocks();
  resetStorage();
  const submissions = await Submission.find({}, { _id: 1 })
    .setOptions({ includeSoftDeleted: true })
    .lean();
  submissions.forEach((s) => touched.add(s._id.toString()));
  for (const id of touched) {
    await rm(path.join(SUBMISSIONS_DIR, id), { recursive: true, force: true });
  }
  touched.clear();
  await clearTestDb();
  resetFixtureCounters();
});

afterAll(async () => {
  global._mongoose = { conn: null, promise: null };
  await mongoose.disconnect();
  await replSet.stop();
});

async function setupProject() {
  const { user: instructor, token: instructorToken } = await createTestUser();
  const { course } = await createTestCourse(instructor._id, { isPublished: true });
  const { assignment } = await createTestAssignment(course._id, {
    assignmentType: "project",
    isPublished: true,
  });
  const base = `/api/courses/${course._id}/assignments/${assignment._id}`;
  const params = () => ({
    params: Promise.resolve({
      id: course._id.toString(),
      assignmentId: assignment._id.toString(),
    }),
  });

  async function addStudent() {
    const { user, token } = await createTestUser();
    await createTestEnrollment(course._id, user._id);
    return { user, token };
  }

  function upload(token: string) {
    const form = new FormData();
    form.append("files", new File(["work"], "work.txt", { type: "text/plain" }));
    return UPLOAD(
      new NextRequest(new URL(`${base}/files`, "http://localhost:3000"), {
        method: "POST",
        headers: {
          "X-Requested-With": "XMLHttpRequest",
          Cookie: `${AUTHJS_SESSION_COOKIE}=${token}`,
        },
        body: form,
      }),
      params()
    );
  }

  const deleteAssignment = () =>
    DELETE_ASSIGNMENT(
      buildRequest("DELETE", base, { token: instructorToken }),
      params()
    );

  return { assignment, addStudent, upload, deleteAssignment };
}

/** Every file named by a record, as paths on disk */
async function recordedPaths() {
  const submissions = await Submission.find().setOptions({
    includeSoftDeleted: true,
  });
  return submissions.flatMap((submission) => {
    touched.add(submission._id.toString());
    return (submission.files ?? []).map((file) =>
      path.join(SUBMISSIONS_DIR, submission._id.toString(), file.filename)
    );
  });
}

/** Holds a call at this point until release() */
function gate() {
  let release!: () => void;
  let arrive!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  const wait = () => {
    arrive();
    return released;
  };
  return { wait, arrived, release };
}

describe("assignment deletion", () => {
  async function twoStudentsWithFiles() {
    const project = await setupProject();
    for (let i = 0; i < 2; i++) {
      const { token } = await project.addStudent();
      expect((await project.upload(token)).status).toBe(200);
    }
    const paths = await recordedPaths();
    expect(paths).toHaveLength(2);
    return { ...project, paths };
  }

  it("succeeds and logs the ids when only some files can be removed", async () => {
    const { assignment, deleteAssignment, paths } = await twoStudentsWithFiles();
    const [first, second] = await Submission.find().sort({ _id: 1 });
    const local = new LocalFileStorage();
    const deletePrefix = jest.fn(async (prefix: string) => {
      if (prefix.endsWith(second._id.toString())) {
        throw new Error("Storage outage");
      }
      await local.deletePrefix(prefix);
    });
    setStorageForTesting({
      upload: jest.fn(),
      download: jest.fn(),
      delete: jest.fn(),
      deletePrefix,
    });
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const res = await deleteAssignment();

    expect(res.status).toBe(200);
    expect(await Assignment.findById(assignment._id)).toBeNull();
    expect(await Submission.countDocuments()).toBe(0);
    // Once each: no second sweep
    expect(deletePrefix).toHaveBeenCalledTimes(2);
    expect(paths.filter((p) => existsSync(p))).toHaveLength(1);
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain(first._id.toString());
    expect(logged).toContain(second._id.toString());
  });

  it("keeps records and files when the transaction fails", async () => {
    const { assignment, deleteAssignment, paths } = await twoStudentsWithFiles();
    jest
      .spyOn(Assignment.prototype, "deleteOne")
      .mockRejectedValueOnce(new Error("Write failed"));
    jest.spyOn(console, "error").mockImplementation(() => {});

    const res = await deleteAssignment();

    expect(res.status).toBe(500);
    expect(await Assignment.findById(assignment._id)).not.toBeNull();
    expect(await recordedPaths()).toHaveLength(2);
    expect(paths.every((p) => existsSync(p))).toBe(true);
  });

  it("also removes the files of soft-deleted submissions", async () => {
    const { deleteAssignment, paths } = await twoStudentsWithFiles();
    await Submission.updateMany({}, { $set: { deletedAt: new Date() } });

    expect((await deleteAssignment()).status).toBe(200);

    expect(paths.some((p) => existsSync(p))).toBe(false);
  });
});

describe("attach update that throws", () => {
  async function setup(commit: boolean) {
    const project = await setupProject();
    const { user, token } = await project.addStudent();
    const submission = await Submission.create({
      assignment: project.assignment._id,
      student: user._id,
    });
    touched.add(submission._id.toString());
    const original = Submission.findOneAndUpdate.bind(Submission);
    jest.spyOn(Submission, "findOneAndUpdate").mockImplementationOnce(((
      ...args: Parameters<typeof original>
    ) =>
      (async () => {
        if (commit) await original(...args);
        throw new Error("Connection lost");
      })()) as unknown as typeof Submission.findOneAndUpdate);
    jest.spyOn(console, "error").mockImplementation(() => {});
    const dir = path.join(SUBMISSIONS_DIR, submission._id.toString());
    return { ...project, token, dir };
  }

  it("keeps the files and reports success when the write was committed", async () => {
    const { upload, token } = await setup(true);

    const { status, data } = await parseResponse<{ totalFiles: number }>(
      await upload(token)
    );

    expect(status).toBe(200);
    expect(data.totalFiles).toBe(1);
    const paths = await recordedPaths();
    expect(paths).toHaveLength(1);
    expect(existsSync(paths[0])).toBe(true);
  });

  it("removes the files when the write was not committed", async () => {
    const { upload, token, dir } = await setup(false);

    expect((await upload(token)).status).toBe(500);

    expect(await recordedPaths()).toHaveLength(0);
    expect(await readdir(dir)).toEqual([]);
  });

  it.each([true, false])(
    "keeps the files when the lookup also fails (committed: %s)",
    async (commit) => {
      const { upload, token, dir } = await setup(commit);
      const findOne = Submission.findOne.bind(Submission);
      jest.spyOn(Submission, "findOne").mockImplementation(((
        filter: Record<string, unknown>
      ) => {
        if (filter["files.id"]) throw new Error("Still unreachable");
        return findOne(filter);
      }) as typeof Submission.findOne);

      expect((await upload(token)).status).toBe(500);

      const stored = await readdir(dir);
      expect(stored).toHaveLength(1);
      expect(JSON.stringify((console.error as jest.Mock).mock.calls)).toContain(
        stored[0]
      );
    }
  );
});

describe("upload overlapping assignment deletion", () => {
  async function expectNothingLeft(response: Response, paths: string[]) {
    expect(response.status).toBe(404);
    expect(
      await Submission.countDocuments().setOptions({ includeSoftDeleted: true })
    ).toBe(0);
    for (const dir of paths) {
      expect(existsSync(dir) ? await readdir(dir) : []).toEqual([]);
    }
  }

  /** Pauses the upload after validation, before it creates the draft */
  function pauseBeforeDraft() {
    const pause = gate();
    const original = Submission.findOneAndUpdate.bind(Submission);
    jest.spyOn(Submission, "findOneAndUpdate").mockImplementationOnce(((
      ...args: Parameters<typeof original>
    ) =>
      (async () => {
        await pause.wait();
        return original(...args);
      })()) as unknown as typeof Submission.findOneAndUpdate);
    return pause;
  }

  /** Records where the upload stores files, and runs `hook` during the write */
  function watchStorage(hook: () => Promise<void>) {
    const local = new LocalFileStorage();
    const dirs: string[] = [];
    setStorageForTesting({
      async upload(buffer, key) {
        const submissionId = key.split("/")[1];
        touched.add(submissionId);
        dirs.push(path.join(SUBMISSIONS_DIR, submissionId));
        await local.upload(buffer, key);
        await hook();
        return key;
      },
      download: (key) => local.download(key),
      delete: (key) => local.delete(key),
      deletePrefix: (prefix) => local.deletePrefix(prefix),
    });
    return dirs;
  }

  it("deletion first, then the draft and attach", async () => {
    const { addStudent, upload, deleteAssignment } = await setupProject();
    const { token } = await addStudent();
    const dirs = watchStorage(async () => {});
    const pause = pauseBeforeDraft();

    const uploading = upload(token);
    await pause.arrived;
    expect((await deleteAssignment()).status).toBe(200);
    pause.release();

    await expectNothingLeft(await uploading, dirs);
    expect(dirs).toHaveLength(1);
  });

  it("draft first, then deletion, then the attach", async () => {
    const { addStudent, upload, deleteAssignment } = await setupProject();
    const { token } = await addStudent();
    const pause = gate();
    const dirs = watchStorage(pause.wait);

    const uploading = upload(token);
    await pause.arrived;
    expect((await deleteAssignment()).status).toBe(200);
    pause.release();

    await expectNothingLeft(await uploading, dirs);
  });

  it("removes a new empty draft when the storage write then fails", async () => {
    const { addStudent, upload, deleteAssignment } = await setupProject();
    const { token } = await addStudent();
    const dirs = watchStorage(async () => {
      throw new Error("Storage outage");
    });
    const pause = pauseBeforeDraft();
    jest.spyOn(console, "error").mockImplementation(() => {});

    const uploading = upload(token);
    await pause.arrived;
    expect((await deleteAssignment()).status).toBe(200);
    pause.release();

    await expectNothingLeft(await uploading, dirs);
  });
});
