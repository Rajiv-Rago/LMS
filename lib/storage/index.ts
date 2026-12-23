export interface FileStorage {
  upload(file: Buffer, key: string, contentType: string): Promise<string>;
  download(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  deletePrefix(prefix: string): Promise<void>;
}

export { InvalidStorageKeyError, StorageConfigurationError } from "./errors";
export { validateStorageKey, validateStoragePrefix } from "./keys";
export {
  getStorage,
  getUploadStorage,
  assertUploadStorageConfigured,
  assertLocalUploadAllowed,
  isServerlessRuntime,
  isProductionServerlessLocalStorage,
  SERVERLESS_LOCAL_UPLOAD_ERROR,
  resetStorage,
  setStorageForTesting,
} from "./factory";
