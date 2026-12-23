import { mkdir, mkdtemp, rm, symlink, writeFile } from "fs/promises";
import { existsSync } from "fs";
import os from "os";
import path from "path";
import { Readable } from "stream";
import {
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";
import {
  InvalidStorageKeyError,
  StorageConfigurationError,
  validateStorageKey,
  validateStoragePrefix,
  isProductionServerlessLocalStorage,
  assertUploadStorageConfigured,
  getStorage,
  resetStorage,
} from "./index";
import { LocalFileStorage } from "./local";
import { S3FileStorage } from "./s3";
import {
  buildSubmissionFileKey,
  buildSubmissionFileUrl,
  deleteSubmissionFiles,
} from "@/lib/submissionFiles";

const VALID_SUBMISSION_ID = "507f1f77bcf86cd799439011";
const VALID_SUBMISSION_ID_2 = "507f1f77bcf86cd799439012";

describe("lib/storage key validation", () => {
  it("accepts valid relative keys and prefixes", () => {
    expect(
      validateStorageKey(`submissions/${VALID_SUBMISSION_ID}/file-1.txt`)
    ).toBe(`submissions/${VALID_SUBMISSION_ID}/file-1.txt`);
    expect(validateStoragePrefix(`submissions/${VALID_SUBMISSION_ID}`)).toBe(
      `submissions/${VALID_SUBMISSION_ID}`
    );
    expect(validateStoragePrefix(`submissions/${VALID_SUBMISSION_ID}/`)).toBe(
      `submissions/${VALID_SUBMISSION_ID}`
    );
  });

  it("rejects traversal, absolute paths, backslashes, control chars, empty segments, and drive letters", () => {
    const unsafeKeys = [
      "",
      "/",
      "/submissions/abc/file.txt",
      "submissions/abc/file.txt/",
      "../secret.txt",
      "submissions/../secret.txt",
      "submissions/./file.txt",
      "submissions//file.txt",
      "submissions\\abc\\file.txt",
      "submissions/abc/file\0.txt",
      "submissions/abc/file\n.txt",
      "C:/windows/win.ini",
      "submissions/C:/file.txt",
    ];

    for (const key of unsafeKeys) {
      expect(() => validateStorageKey(key)).toThrow(InvalidStorageKeyError);
    }

    for (const prefix of ["", "/", "//", "../submissions", "submissions//abc", "a\\b"]) {
      expect(() => validateStoragePrefix(prefix)).toThrow(InvalidStorageKeyError);
    }
  });
});

describe("LocalFileStorage", () => {
  let tempRoot: string;
  let storageDir: string;
  let outsideDir: string;
  const envSnapshot: Record<string, string | undefined> = {};

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "lms-storage-test-"));
    storageDir = path.join(tempRoot, "uploads");
    outsideDir = path.join(tempRoot, "outside");
    envSnapshot.NODE_ENV = process.env.NODE_ENV;
    envSnapshot.VERCEL = process.env.VERCEL;
    envSnapshot.VERCEL_ENV = process.env.VERCEL_ENV;
    envSnapshot.AWS_LAMBDA_FUNCTION_NAME = process.env.AWS_LAMBDA_FUNCTION_NAME;
    envSnapshot.STORAGE_PROVIDER = process.env.STORAGE_PROVIDER;
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(envSnapshot)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetStorage();
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("uploads, downloads, deletes, and deletes prefixes safely", async () => {
    const storage = new LocalFileStorage(storageDir);
    const key1 = `submissions/${VALID_SUBMISSION_ID}/a.txt`;
    const key2 = `submissions/${VALID_SUBMISSION_ID}/b.txt`;

    await storage.upload(Buffer.from("alpha"), key1, "text/plain");
    await storage.upload(Buffer.from("beta"), key2, "text/plain");

    expect((await storage.download(key1))?.toString()).toBe("alpha");
    expect(await storage.download(`submissions/${VALID_SUBMISSION_ID}/missing.txt`)).toBeNull();

    await storage.delete(key1);
    expect(await storage.download(key1)).toBeNull();
    // Idempotent delete for already-missing file
    await expect(storage.delete(key1)).resolves.toBeUndefined();

    await storage.deletePrefix(`submissions/${VALID_SUBMISSION_ID}`);
    expect(await storage.download(key2)).toBeNull();
    expect(existsSync(path.join(storageDir, "submissions", VALID_SUBMISSION_ID))).toBe(false);
  });

  it("rejects unsafe keys and symlinks pointing outside basePath", async () => {
    const storage = new LocalFileStorage(storageDir);

    await expect(
      storage.upload(Buffer.from("x"), "../escape.txt", "text/plain")
    ).rejects.toThrow(InvalidStorageKeyError);
    await expect(
      storage.download("submissions/../escape.txt")
    ).rejects.toThrow(InvalidStorageKeyError);
    await expect(
      storage.delete("submissions/../escape.txt")
    ).rejects.toThrow(InvalidStorageKeyError);
    await expect(
      storage.deletePrefix("../outside")
    ).rejects.toThrow(InvalidStorageKeyError);

    // Create a symlink inside storageDir pointing to a secret file outside
    const subDir = path.join(storageDir, "submissions", VALID_SUBMISSION_ID);
    await rm(outsideDir, { recursive: true, force: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(subDir, { recursive: true });
    const secretPath = path.join(outsideDir, "secret.txt");
    await writeFile(secretPath, "top-secret");
    await symlink(secretPath, path.join(subDir, "link.txt"));

    await expect(
      storage.download(`submissions/${VALID_SUBMISSION_ID}/link.txt`)
    ).rejects.toThrow(InvalidStorageKeyError);
    await expect(
      storage.delete(`submissions/${VALID_SUBMISSION_ID}/link.txt`)
    ).rejects.toThrow(InvalidStorageKeyError);
    expect(existsSync(secretPath)).toBe(true);
  });

  it("works when the submissions folder is linked from another volume", async () => {
    await mkdir(outsideDir, { recursive: true });
    await mkdir(storageDir, { recursive: true });
    await symlink(outsideDir, path.join(storageDir, "submissions"));
    const storage = new LocalFileStorage(storageDir);
    const key = `submissions/${VALID_SUBMISSION_ID}/a.txt`;

    await storage.upload(Buffer.from("alpha"), key, "text/plain");
    expect((await storage.download(key))?.toString()).toBe("alpha");
    await storage.deletePrefix(`submissions/${VALID_SUBMISSION_ID}`);
    expect(await storage.download(key)).toBeNull();
  });

  it("refuses a submission folder that is a link", async () => {
    const link = path.join(storageDir, "submissions", VALID_SUBMISSION_ID);
    await mkdir(path.dirname(link), { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "secret.txt"), "top-secret");
    await symlink(outsideDir, link);
    const storage = new LocalFileStorage(storageDir);

    await expect(
      storage.download(`submissions/${VALID_SUBMISSION_ID}/secret.txt`)
    ).rejects.toThrow(InvalidStorageKeyError);
    await expect(
      storage.deletePrefix(`submissions/${VALID_SUBMISSION_ID}`)
    ).rejects.toThrow(InvalidStorageKeyError);
    expect(existsSync(path.join(outsideDir, "secret.txt"))).toBe(true);
  });

  it("blocks local uploads in serverless production", async () => {
    const storage = new LocalFileStorage(storageDir);
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    process.env.VERCEL = "1";
    process.env.STORAGE_PROVIDER = "local";

    await expect(
      storage.upload(
        Buffer.from("hi"),
        `submissions/${VALID_SUBMISSION_ID}/file.txt`,
        "text/plain"
      )
    ).rejects.toThrow(StorageConfigurationError);
  });
});

describe("S3FileStorage with mocked client", () => {
  function createMockS3() {
    const objects = new Map<string, { body: Buffer; contentType?: string }>();
    const send = jest.fn(async (command: unknown) => {
      if (command instanceof PutObjectCommand) {
        const { Key, Body, ContentType } = command.input;
        objects.set(Key!, {
          body: Buffer.isBuffer(Body) ? Body : Buffer.from(Body as Uint8Array),
          contentType: ContentType,
        });
        return {};
      }
      if (command instanceof GetObjectCommand) {
        const item = objects.get(command.input.Key!);
        if (!item) {
          const err = new Error("NoSuchKey");
          err.name = "NoSuchKey";
          throw err;
        }
        return {
          Body: {
            transformToByteArray: async () => new Uint8Array(item.body),
          },
        };
      }
      if (command instanceof DeleteObjectCommand) {
        objects.delete(command.input.Key!);
        return {};
      }
      if (command instanceof ListObjectsV2Command) {
        const prefix = command.input.Prefix ?? "";
        const matching = Array.from(objects.keys())
          .filter((k) => k.startsWith(prefix))
          .sort();
        // Page size 2. Like S3, resume after the last key returned, so that
        // deleting a page does not shift the next one.
        const after = command.input.ContinuationToken ?? "";
        const rest = matching.filter((k) => k > after);
        const page = rest.slice(0, 2);
        const truncated = rest.length > page.length;
        return {
          Contents: page.map((Key) => ({ Key })),
          IsTruncated: truncated,
          NextContinuationToken: truncated ? page[page.length - 1] : undefined,
        };
      }
      if (command instanceof DeleteObjectsCommand) {
        for (const obj of command.input.Delete?.Objects ?? []) {
          if (obj.Key) objects.delete(obj.Key);
        }
        return { Errors: [] };
      }
      throw new Error(`Unexpected S3 command: ${String(command)}`);
    });

    return { objects, send };
  }

  it("uploads, downloads, deletes, and paginates deletePrefix without touching disk", async () => {
    const { objects, send } = createMockS3();
    const storage = new S3FileStorage({ bucket: "test-bucket", client: { send } });

    const k1 = `submissions/${VALID_SUBMISSION_ID}/1.txt`;
    const k2 = `submissions/${VALID_SUBMISSION_ID}/2.txt`;
    const k3 = `submissions/${VALID_SUBMISSION_ID}/3.txt`;
    const other = `submissions/${VALID_SUBMISSION_ID_2}/keep.txt`;

    await storage.upload(Buffer.from("one"), k1, "text/plain");
    await storage.upload(Buffer.from("two"), k2, "text/plain");
    await storage.upload(Buffer.from("three"), k3, "text/plain");
    await storage.upload(Buffer.from("keep"), other, "text/plain");

    expect((await storage.download(k1))?.toString()).toBe("one");
    expect(await storage.download(`submissions/${VALID_SUBMISSION_ID}/absent.txt`)).toBeNull();

    await storage.delete(k1);
    expect(objects.has(k1)).toBe(false);

    // Re-add k1 so prefix has 3 objects and forces 2 pages
    await storage.upload(Buffer.from("one"), k1, "text/plain");
    await storage.deletePrefix(`submissions/${VALID_SUBMISSION_ID}`);

    expect(objects.has(k1)).toBe(false);
    expect(objects.has(k2)).toBe(false);
    expect(objects.has(k3)).toBe(false);
    expect(objects.has(other)).toBe(true);
  });

  it("supports Node Readable streams on download and propagates unexpected S3 errors", async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ Body: Readable.from([Buffer.from("streamed")]) })
      .mockRejectedValueOnce(new Error("AccessDenied"))
      .mockRejectedValueOnce(new Error("NetworkTimeout"));

    const storage = new S3FileStorage({ bucket: "test-bucket", client: { send } });

    const data = await storage.download(`submissions/${VALID_SUBMISSION_ID}/a.txt`);
    expect(data?.toString()).toBe("streamed");

    await expect(
      storage.download(`submissions/${VALID_SUBMISSION_ID}/a.txt`)
    ).rejects.toThrow("AccessDenied");
    await expect(
      storage.delete(`submissions/${VALID_SUBMISSION_ID}/a.txt`)
    ).rejects.toThrow("NetworkTimeout");
  });

  it("rejects unsafe keys before calling the S3 client", async () => {
    const send = jest.fn();
    const storage = new S3FileStorage({ bucket: "test-bucket", client: { send } });

    await expect(
      storage.upload(Buffer.from("x"), "../bad.txt", "text/plain")
    ).rejects.toThrow(InvalidStorageKeyError);
    await expect(storage.download("/leading/slash.txt")).rejects.toThrow(
      InvalidStorageKeyError
    );
    await expect(storage.delete("a\\b.txt")).rejects.toThrow(
      InvalidStorageKeyError
    );
    await expect(storage.deletePrefix("submissions/..")).rejects.toThrow(
      InvalidStorageKeyError
    );
    expect(send).not.toHaveBeenCalled();
  });

  it("validates required S3 configuration", () => {
    const origBucket = process.env.S3_BUCKET;
    const origKey = process.env.S3_ACCESS_KEY_ID;
    const origSecret = process.env.S3_SECRET_ACCESS_KEY;
    try {
      delete process.env.S3_BUCKET;
      expect(() => new S3FileStorage()).toThrow(StorageConfigurationError);
      expect(
        () => new S3FileStorage({ bucket: "b", accessKeyId: "only-id" })
      ).toThrow(StorageConfigurationError);
    } finally {
      if (origBucket === undefined) delete process.env.S3_BUCKET;
      else process.env.S3_BUCKET = origBucket;
      if (origKey === undefined) delete process.env.S3_ACCESS_KEY_ID;
      else process.env.S3_ACCESS_KEY_ID = origKey;
      if (origSecret === undefined) delete process.env.S3_SECRET_ACCESS_KEY;
      else process.env.S3_SECRET_ACCESS_KEY = origSecret;
    }
  });
});

describe("serverless guard and storage factory", () => {
  afterEach(() => {
    resetStorage();
  });

  it("detects local storage on serverless production and allows dev, self-hosted prod, and S3", () => {
    expect(
      isProductionServerlessLocalStorage({
        NODE_ENV: "development",
        STORAGE_PROVIDER: "local",
      })
    ).toBe(false);

    expect(
      isProductionServerlessLocalStorage({
        NODE_ENV: "production",
        STORAGE_PROVIDER: "local",
      })
    ).toBe(false);

    expect(
      isProductionServerlessLocalStorage({
        NODE_ENV: "production",
        VERCEL: "1",
      })
    ).toBe(true);

    expect(
      isProductionServerlessLocalStorage({
        NODE_ENV: "production",
        VERCEL_ENV: "production",
        STORAGE_PROVIDER: "local",
      })
    ).toBe(true);

    expect(
      isProductionServerlessLocalStorage({
        NODE_ENV: "production",
        AWS_LAMBDA_FUNCTION_NAME: "lms-fn",
        STORAGE_PROVIDER: "local",
      })
    ).toBe(true);

    expect(
      isProductionServerlessLocalStorage({
        NODE_ENV: "production",
        VERCEL: "1",
        STORAGE_PROVIDER: "s3",
      })
    ).toBe(false);
  });

  it("validates upload storage configuration clearly", () => {
    expect(() =>
      assertUploadStorageConfigured({
        NODE_ENV: "production",
        VERCEL: "1",
        STORAGE_PROVIDER: "local",
      })
    ).toThrow(StorageConfigurationError);

    expect(() =>
      assertUploadStorageConfigured({
        NODE_ENV: "production",
        VERCEL: "1",
        STORAGE_PROVIDER: "s3",
      })
    ).toThrow(/S3_BUCKET/);

    expect(() =>
      assertUploadStorageConfigured({
        NODE_ENV: "production",
        VERCEL: "1",
        STORAGE_PROVIDER: "s3",
        S3_BUCKET: "my-private-bucket",
        S3_REGION: "us-east-1",
        S3_ACCESS_KEY_ID: "key",
        S3_SECRET_ACCESS_KEY: "secret",
      })
    ).not.toThrow();
  });

  it("instantiates LocalFileStorage by default and S3FileStorage when configured", () => {
    const origProvider = process.env.STORAGE_PROVIDER;
    const origBucket = process.env.S3_BUCKET;
    try {
      delete process.env.STORAGE_PROVIDER;
      resetStorage();
      expect(getStorage()).toBeInstanceOf(LocalFileStorage);

      process.env.STORAGE_PROVIDER = "s3";
      process.env.S3_BUCKET = "my-bucket";
      resetStorage();
      expect(getStorage()).toBeInstanceOf(S3FileStorage);
    } finally {
      if (origProvider === undefined) delete process.env.STORAGE_PROVIDER;
      else process.env.STORAGE_PROVIDER = origProvider;
      if (origBucket === undefined) delete process.env.S3_BUCKET;
      else process.env.S3_BUCKET = origBucket;
      resetStorage();
    }
  });
});

describe("lib/submissionFiles helpers", () => {
  it("builds safe submission keys and /api/files URLs", () => {
    expect(buildSubmissionFileKey(VALID_SUBMISSION_ID, "report.pdf")).toBe(
      `submissions/${VALID_SUBMISSION_ID}/report.pdf`
    );
    expect(buildSubmissionFileUrl(VALID_SUBMISSION_ID, "report.pdf")).toBe(
      `/api/files/submissions/${VALID_SUBMISSION_ID}/report.pdf`
    );
    expect(() => buildSubmissionFileKey("bad-id", "report.pdf")).toThrow(
      InvalidStorageKeyError
    );
    expect(() =>
      buildSubmissionFileKey(VALID_SUBMISSION_ID, "../secret.txt")
    ).toThrow(InvalidStorageKeyError);
  });

  it("deleteSubmissionFiles removes all prefixes, deduplicates IDs, and validates upfront", async () => {
    const deletePrefix = jest.fn().mockResolvedValue(undefined);
    const mockStorage = {
      upload: jest.fn(),
      download: jest.fn(),
      delete: jest.fn(),
      deletePrefix,
    };

    await deleteSubmissionFiles([], mockStorage);
    expect(deletePrefix).not.toHaveBeenCalled();

    await deleteSubmissionFiles(
      [VALID_SUBMISSION_ID, VALID_SUBMISSION_ID, VALID_SUBMISSION_ID_2],
      mockStorage
    );
    expect(deletePrefix).toHaveBeenCalledTimes(2);
    expect(deletePrefix).toHaveBeenCalledWith(`submissions/${VALID_SUBMISSION_ID}`);
    expect(deletePrefix).toHaveBeenCalledWith(`submissions/${VALID_SUBMISSION_ID_2}`);

    deletePrefix.mockClear();
    await expect(
      deleteSubmissionFiles([VALID_SUBMISSION_ID, "../escape"], mockStorage)
    ).rejects.toThrow(InvalidStorageKeyError);
    expect(deletePrefix).not.toHaveBeenCalled();
  });

  it("deleteSubmissionFiles deletes 10 at a time and reports every failure", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => i.toString(16).padStart(24, "0"));
    let running = 0;
    let peak = 0;
    const deletePrefix = jest.fn(async (prefix: string) => {
      peak = Math.max(peak, ++running);
      await new Promise((resolve) => setImmediate(resolve));
      running--;
      if (prefix.endsWith(ids[3]) || prefix.endsWith(ids[20])) throw new Error("no");
    });

    const result = deleteSubmissionFiles(ids, {
      upload: jest.fn(),
      download: jest.fn(),
      delete: jest.fn(),
      deletePrefix,
    });

    await expect(result).rejects.toThrow(
      new RegExp(`2 submission.*${ids[3]}.*${ids[20]}`)
    );
    expect(deletePrefix).toHaveBeenCalledTimes(25);
    expect(peak).toBe(10);
  });

  it("deleteSubmissionFiles throws if storage deletion fails so callers can retry", async () => {
    const mockStorage = {
      upload: jest.fn(),
      download: jest.fn(),
      delete: jest.fn(),
      deletePrefix: jest.fn().mockRejectedValue(new Error("S3 unreachable")),
    };

    await expect(
      deleteSubmissionFiles([VALID_SUBMISSION_ID], mockStorage)
    ).rejects.toThrow(/Failed to delete stored files/);
  });
});
