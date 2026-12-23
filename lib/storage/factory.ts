import { StorageConfigurationError } from "./errors";
import type { FileStorage } from "./index";

export const SERVERLESS_LOCAL_UPLOAD_ERROR =
  "File uploads are unavailable: local disk storage does not persist on serverless production. Configure STORAGE_PROVIDER=s3 with S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY.";

let cachedInstance: FileStorage | null = null;
let cachedConfigKey: string | null = null;
let testOverride: FileStorage | null = null;

export function isServerlessRuntime(
  source: NodeJS.ProcessEnv = process.env
): boolean {
  return Boolean(
    source.VERCEL === "1" ||
      source.VERCEL === "true" ||
      source.VERCEL_ENV ||
      source.AWS_LAMBDA_FUNCTION_NAME ||
      source.NETLIFY === "true"
  );
}

function getConfiguredProvider(source: NodeJS.ProcessEnv = process.env): "local" | "s3" {
  const raw = (source.STORAGE_PROVIDER || "local").trim().toLowerCase();
  if (raw === "local" || raw === "s3") {
    return raw;
  }
  throw new StorageConfigurationError(
    `Invalid STORAGE_PROVIDER "${source.STORAGE_PROVIDER}". Expected "local" or "s3".`
  );
}

export function isProductionServerlessLocalStorage(
  source: NodeJS.ProcessEnv = process.env
): boolean {
  const provider = (source.STORAGE_PROVIDER || "local").trim().toLowerCase();
  const isProduction =
    source.NODE_ENV === "production" || source.VERCEL_ENV === "production";
  return isProduction && isServerlessRuntime(source) && provider === "local";
}

export function assertLocalUploadAllowed(
  source: NodeJS.ProcessEnv = process.env
): void {
  if (isProductionServerlessLocalStorage(source)) {
    throw new StorageConfigurationError(SERVERLESS_LOCAL_UPLOAD_ERROR);
  }
}

export function assertUploadStorageConfigured(
  source: NodeJS.ProcessEnv = process.env
): void {
  if (testOverride) return;

  const provider = getConfiguredProvider(source);
  if (provider === "local") {
    assertLocalUploadAllowed(source);
    return;
  }

  const bucket = (source.S3_BUCKET || "").trim();
  if (!bucket) {
    throw new StorageConfigurationError(
      "S3_BUCKET must be set when STORAGE_PROVIDER is s3"
    );
  }

  const accessKeyId = (source.S3_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (source.S3_SECRET_ACCESS_KEY || "").trim();
  if ((accessKeyId && !secretAccessKey) || (!accessKeyId && secretAccessKey)) {
    throw new StorageConfigurationError(
      "Both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together"
    );
  }
}

export function getStorage(): FileStorage {
  if (testOverride) return testOverride;

  const provider = getConfiguredProvider(process.env);
  const configKey =
    provider === "s3"
      ? [
          "s3",
          process.env.S3_BUCKET || "",
          process.env.S3_REGION || "",
          process.env.S3_ENDPOINT || "",
          process.env.S3_FORCE_PATH_STYLE || "",
          process.env.S3_ACCESS_KEY_ID || "",
          process.env.S3_SECRET_ACCESS_KEY ? "set" : "",
        ].join("|")
      : "local";

  if (cachedInstance && cachedConfigKey === configKey) {
    return cachedInstance;
  }

  if (provider === "s3") {
    // Dynamic require avoids loading AWS SDK when using local storage
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { S3FileStorage } = require("./s3") as typeof import("./s3");
    cachedInstance = new S3FileStorage();
  } else {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { LocalFileStorage } = require("./local") as typeof import("./local");
    cachedInstance = new LocalFileStorage();
  }

  cachedConfigKey = configKey;
  return cachedInstance;
}

export function getUploadStorage(): FileStorage {
  assertUploadStorageConfigured(process.env);
  return getStorage();
}

export function setStorageForTesting(storage: FileStorage | null): void {
  testOverride = storage;
  if (!storage) {
    cachedInstance = null;
    cachedConfigKey = null;
  }
}

export function resetStorage(): void {
  testOverride = null;
  cachedInstance = null;
  cachedConfigKey = null;
}
