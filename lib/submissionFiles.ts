import path from "path";
import {
  getStorage,
  InvalidStorageKeyError,
  validateStorageKey,
  validateStoragePrefix,
  type FileStorage,
} from "@/lib/storage";
import { captureException } from "@/lib/logger";

export const SUBMISSIONS_STORAGE_PREFIX = "submissions";
const OBJECT_ID_PATTERN = /^[0-9a-fA-F]{24}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export function isValidSubmissionId(submissionId: string): boolean {
  return OBJECT_ID_PATTERN.test(submissionId);
}

export function isSafeFilename(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes(":") &&
    !CONTROL_CHARS_RE.test(name) &&
    path.basename(name) === name
  );
}

export function buildSubmissionPrefix(submissionId: string): string {
  if (!isValidSubmissionId(submissionId)) {
    throw new InvalidStorageKeyError("Invalid submission ID");
  }
  return validateStoragePrefix(`${SUBMISSIONS_STORAGE_PREFIX}/${submissionId}`);
}

export function buildSubmissionFileKey(
  submissionId: string,
  filename: string
): string {
  if (!isValidSubmissionId(submissionId)) {
    throw new InvalidStorageKeyError("Invalid submission ID");
  }
  if (!isSafeFilename(filename)) {
    throw new InvalidStorageKeyError("Unsafe submission filename");
  }
  return validateStorageKey(
    `${SUBMISSIONS_STORAGE_PREFIX}/${submissionId}/${filename}`
  );
}

export function buildSubmissionFileUrl(
  submissionId: string,
  filename: string
): string {
  const key = buildSubmissionFileKey(submissionId, filename);
  return `/api/files/${key}`;
}

const DELETE_CONCURRENCY = 10;

/**
 * Deletes all stored files for the given submission IDs through lib/storage.
 * Every ID is validated first, and every one is attempted even if some fail;
 * the error then names all that failed.
 *
 * Assignment deletion calls this after its database delete has committed and
 * only logs a failure. A purge that calls it before deleting records can rely
 * on the throw to keep them and retry.
 */
export async function deleteSubmissionFiles(
  submissionIds: Iterable<string | { toString(): string }>,
  storage?: FileStorage
): Promise<void> {
  const uniqueIds = Array.from(
    new Set(
      Array.from(submissionIds, (id) =>
        typeof id === "string" ? id.trim() : id.toString()
      ).filter(Boolean)
    )
  );

  if (uniqueIds.length === 0) {
    return;
  }

  // Validate all prefixes before deleting any files
  const prefixes = uniqueIds.map((id) => buildSubmissionPrefix(id));
  const targetStorage = storage ?? getStorage();

  const failures: Array<{ prefix: string; error: unknown }> = [];
  const pending = prefixes.values();
  // The workers share one iterator, so each prefix is taken once
  const worker = async () => {
    for (const prefix of pending) {
      try {
        await targetStorage.deletePrefix(prefix);
      } catch (error) {
        failures.push({ prefix, error });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(DELETE_CONCURRENCY, prefixes.length) }, worker)
  );

  if (failures.length > 0) {
    const names = failures.map((f) => f.prefix).join(", ");
    throw new Error(
      `Failed to delete stored files for ${failures.length} submission(s): ${names}`,
      { cause: new AggregateError(failures.map((f) => f.error)) }
    );
  }
}

/**
 * Best-effort cleanup for uploaded keys when a subsequent step fails or does not apply.
 * Logs any storage deletion errors instead of throwing so callers can surface the primary error.
 */
export async function cleanupUploadedFiles(
  keys: string[],
  storage?: FileStorage,
  context?: Record<string, unknown>
): Promise<void> {
  if (keys.length === 0) return;

  const targetStorage = storage ?? getStorage();
  for (const key of keys) {
    try {
      await targetStorage.delete(key);
    } catch (error) {
      captureException(error, {
        operation: "Cleanup uploaded submission file",
        key,
        ...context,
      });
    }
  }
}
