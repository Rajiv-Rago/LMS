/**
 * Magic bytes validation — detects binary file types by their header bytes
 * and rejects files whose content contradicts the claimed extension.
 */

interface MagicSignature {
  ext: string;
  bytes: number[];
  offset?: number;
}

const SIGNATURES: MagicSignature[] = [
  { ext: ".pdf", bytes: [0x25, 0x50, 0x44, 0x46] }, // %PDF
  { ext: ".png", bytes: [0x89, 0x50, 0x4e, 0x47] },
  { ext: ".jpg", bytes: [0xff, 0xd8, 0xff] },
  { ext: ".gif", bytes: [0x47, 0x49, 0x46, 0x38] }, // GIF8
  { ext: ".zip", bytes: [0x50, 0x4b, 0x03, 0x04] },
  { ext: ".zip", bytes: [0x50, 0x4b, 0x05, 0x06] }, // empty archive
  { ext: ".bmp", bytes: [0x42, 0x4d] }, // BM
  // WebP: RIFF at 0-3, WEBP at 8-11
  { ext: ".webp", bytes: [0x57, 0x45, 0x42, 0x50], offset: 8 },
];

const KNOWN_BINARY_EXTENSIONS = new Set(SIGNATURES.map((sig) => sig.ext));

// Documents that are ZIP archives, with an entry name each one must contain.
// Entry names are stored uncompressed, so no unzipping is needed.
const ZIP_DOCUMENTS: Record<string, string> = {
  ".docx": "word/",
  ".xlsx": "xl/",
  ".pptx": "ppt/",
  ".odt": "content.xml",
  ".ods": "content.xml",
  ".odp": "content.xml",
};

// Readers accept a PDF header anywhere in the first 1024 bytes
const PDF_HEADER_RANGE = 1024;

function detectBinaryType(buffer: Buffer): string | null {
  const sig = SIGNATURES.find(({ bytes, offset = 0 }) =>
    buffer.subarray(offset, offset + bytes.length).equals(Buffer.from(bytes))
  );
  return sig?.ext ?? null;
}

/**
 * Validates that a file's content matches its claimed extension.
 * Returns null if valid, or an error message string if invalid.
 */
export function validateFileMagic(
  buffer: Buffer,
  filename: string
): string | null {
  let ext = ("." + (filename.split(".").pop() || "")).toLowerCase();
  if (ext === ".jpeg") ext = ".jpg";
  const detected = detectBinaryType(buffer);
  const mismatch = `File content does not match extension ${ext}`;

  if (detected === ext) return null;

  if (ext === ".pdf" && buffer.subarray(0, PDF_HEADER_RANGE).includes("%PDF")) {
    return null;
  }

  const requiredEntry = ZIP_DOCUMENTS[ext];
  if (requiredEntry) {
    return detected === ".zip" && buffer.includes(requiredEntry) ? null : mismatch;
  }

  if (KNOWN_BINARY_EXTENSIONS.has(ext)) return mismatch;

  // "BM" is too short to tell a bitmap from text that starts with those letters
  if (detected && detected !== ".bmp") {
    return `${mismatch} (detected ${detected})`;
  }

  // Text and unrecognised formats have no signature to check
  return null;
}
