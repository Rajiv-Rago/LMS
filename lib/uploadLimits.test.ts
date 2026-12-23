import { env } from "@/lib/env";
import { maxUploadBytes } from "./uploadLimits";
import { formatSizeLimit } from "./utils/fileSize";

const MB = 1024 * 1024;

describe("maxUploadBytes", () => {
  const original = env.MAX_UPLOAD_SIZE_MB;
  afterEach(() => {
    env.MAX_UPLOAD_SIZE_MB = original;
  });

  it("uses the site limit, or a project's own limit when lower", () => {
    env.MAX_UPLOAD_SIZE_MB = 25;
    expect(maxUploadBytes()).toBe(25 * MB);
    expect(maxUploadBytes({ maxFileSize: 5 * MB })).toBe(5 * MB);
    expect(maxUploadBytes({ maxFileSize: 50 * MB })).toBe(25 * MB);
  });

  it("lets projects saved with the former 10 MB default follow the site limit", () => {
    env.MAX_UPLOAD_SIZE_MB = 25;
    expect(maxUploadBytes({ maxFileSize: 10 * MB })).toBe(25 * MB);
    env.MAX_UPLOAD_SIZE_MB = 4;
    expect(maxUploadBytes({ maxFileSize: 10 * MB })).toBe(4 * MB);
  });
});

it.each([
  [4 * MB, "4MB"],
  [Math.floor(4.4 * MB), "4.4MB"],
  [4.5 * MB, "4.5MB"],
  [512 * 1024, "512KB"],
])("formats %d bytes as %s", (bytes, text) => {
  expect(formatSizeLimit(bytes)).toBe(text);
});
