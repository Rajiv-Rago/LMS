import { env } from "@/lib/env";
import { BYTES_PER_MB } from "@/lib/utils/fileSize";

// Projects were saved with this value by default before MAX_UPLOAD_SIZE_MB
// existed, so it means "no limit chosen".
const FORMER_DEFAULT_BYTES = 10 * BYTES_PER_MB;

/**
 * The largest file a project accepts: MAX_UPLOAD_SIZE_MB, or the project's own
 * limit when that is lower.
 */
export function maxUploadBytes(
  projectSettings?: { maxFileSize?: number } | null
): number {
  const siteLimit = Math.floor(env.MAX_UPLOAD_SIZE_MB * BYTES_PER_MB);
  const own = projectSettings?.maxFileSize;
  return own && own !== FORMER_DEFAULT_BYTES ? Math.min(own, siteLimit) : siteLimit;
}
