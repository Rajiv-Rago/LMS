export const BYTES_PER_MB = 1024 * 1024;

/** Formats a size limit, such as "4MB" or "4.4MB", without rounding it up. */
export function formatSizeLimit(bytes: number): string {
  if (bytes < BYTES_PER_MB) return `${Math.max(1, Math.floor(bytes / 1024))}KB`;
  return `${Math.floor((bytes / BYTES_PER_MB) * 10 + 0.001) / 10}MB`;
}
