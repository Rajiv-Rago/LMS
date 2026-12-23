import { InvalidStorageKeyError } from "./errors";

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

function validateSegments(raw: string, label: string): string[] {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new InvalidStorageKeyError(`${label} must be a non-empty string`);
  }

  if (CONTROL_CHARS_RE.test(raw)) {
    throw new InvalidStorageKeyError(`${label} contains control characters`);
  }

  if (raw.includes("\\")) {
    throw new InvalidStorageKeyError(`${label} must not contain backslashes`);
  }

  if (raw.startsWith("/") || raw.endsWith("/")) {
    throw new InvalidStorageKeyError(
      `${label} must be a relative path without leading or trailing slashes`
    );
  }

  const segments = raw.split("/");
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.includes(":")
    ) {
      throw new InvalidStorageKeyError(`${label} contains an unsafe path segment`);
    }
  }

  return segments;
}

/**
 * Validates an object storage key (e.g. "submissions/<submissionId>/<filename>").
 * Rejects absolute paths, path traversal, backslashes, control characters, empty segments, and drive prefixes.
 */
export function validateStorageKey(key: string): string {
  const segments = validateSegments(key, "Storage key");
  return segments.join("/");
}

/**
 * Validates a storage key prefix (e.g. "submissions/<submissionId>").
 * Accepts an optional single trailing slash and returns the normalized prefix without a trailing slash.
 */
export function validateStoragePrefix(prefix: string): string {
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new InvalidStorageKeyError("Storage prefix must be a non-empty string");
  }

  const normalized = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  if (normalized.length === 0) {
    throw new InvalidStorageKeyError("Storage prefix must not be root");
  }

  const segments = validateSegments(normalized, "Storage prefix");
  return segments.join("/");
}
