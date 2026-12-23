import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { validateEnv } from "./env";

const BASE_ENV: NodeJS.ProcessEnv = {
  MONGODB_URI: "mongodb://localhost:27017/kantigo-test",
  NODE_ENV: "test",
};

const EXAMPLE_SECRET = "replace-with-32-byte-random-hex-string";
const BUILD_PLACEHOLDER_SECRET = "build-only-placeholder-secret-32chars";

describe("validateEnv AUTH_SECRET hardening", () => {
  it("accepts a cryptographically random 32-byte hex secret", () => {
    const secret = crypto.randomBytes(32).toString("hex");
    const parsed = validateEnv({ ...BASE_ENV, AUTH_SECRET: secret });

    expect(parsed.AUTH_SECRET).toBe(secret);
  });

  it("keeps working with CI and Jest test secrets", () => {
    for (const secret of [
      "ci-test-secret-value-for-github-actions-minimum-length",
      "ci-build-secret-value-for-github-actions-minimum-length",
      "test-auth-secret-for-jest-runner-32",
    ]) {
      expect(validateEnv({ ...BASE_ENV, AUTH_SECRET: secret }).AUTH_SECRET).toBe(
        secret
      );
    }
  });

  it("rejects the published .env.example placeholder without echoing it", () => {
    let caught: unknown;
    try {
      validateEnv({ ...BASE_ENV, AUTH_SECRET: EXAMPLE_SECRET });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toMatch(/AUTH_SECRET/);
    expect(message).toMatch(/randomBytes\(32\)/);
    expect(message).not.toContain(EXAMPLE_SECRET);
  });

  it("rejects whitespace-padded and case-changed variants of the example value", () => {
    expect(() =>
      validateEnv({
        ...BASE_ENV,
        AUTH_SECRET: `  ${EXAMPLE_SECRET.toUpperCase()}  `,
      })
    ).toThrow(/placeholder or example value/i);
  });

  it("rejects the Dockerfile build-only placeholder at runtime without echoing it", () => {
    let caught: unknown;
    try {
      validateEnv({
        ...BASE_ENV,
        NODE_ENV: "production",
        AUTH_SECRET: BUILD_PLACEHOLDER_SECRET,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toMatch(/AUTH_SECRET/);
    expect(message).toMatch(/randomBytes\(32\)/);
    expect(message).not.toContain(BUILD_PLACEHOLDER_SECRET);
  });

  it("rejects missing, blank, whitespace-only, and short AUTH_SECRET values", () => {
    const shortSecret = "too-short-secret-value-31-chars";
    expect(shortSecret).toHaveLength(31);

    expect(() => validateEnv({ ...BASE_ENV })).toThrow(/AUTH_SECRET/);
    expect(() => validateEnv({ ...BASE_ENV, AUTH_SECRET: "" })).toThrow(
      /AUTH_SECRET/
    );
    expect(() =>
      validateEnv({ ...BASE_ENV, AUTH_SECRET: " ".repeat(40) })
    ).toThrow(/AUTH_SECRET/);

    let shortError: unknown;
    try {
      validateEnv({ ...BASE_ENV, AUTH_SECRET: shortSecret });
    } catch (error) {
      shortError = error;
    }
    expect(shortError).toBeInstanceOf(Error);
    expect((shortError as Error).message).toMatch(/at least 32 characters/);
    expect((shortError as Error).message).not.toContain(shortSecret);
  });

  it("rejects the example value during startup module evaluation", () => {
    const originalSecret = process.env.AUTH_SECRET;
    try {
      process.env.AUTH_SECRET = EXAMPLE_SECRET;
      let caught: unknown;
      jest.isolateModules(() => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require("./env");
        } catch (error) {
          caught = error;
        }
      });

      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toMatch(/randomBytes\(32\)/);
      expect((caught as Error).message).not.toContain(EXAMPLE_SECRET);
    } finally {
      process.env.AUTH_SECRET = originalSecret;
    }
  });
});

describe("course trash environment settings", () => {
  const validAuth = {
    ...BASE_ENV,
    AUTH_SECRET: "test-auth-secret-for-jest-runner-32",
  };

  it("defaults COURSE_TRASH_DAYS to 30 and COURSE_TRASH_AUTO_PURGE to false", () => {
    const parsed = validateEnv(validAuth);
    expect(parsed.COURSE_TRASH_DAYS).toBe(30);
    expect(parsed.COURSE_TRASH_AUTO_PURGE).toBe(false);
  });

  it("accepts positive integer COURSE_TRASH_DAYS and rejects invalid values", () => {
    expect(validateEnv({ ...validAuth, COURSE_TRASH_DAYS: "1" }).COURSE_TRASH_DAYS).toBe(1);
    expect(validateEnv({ ...validAuth, COURSE_TRASH_DAYS: "7" }).COURSE_TRASH_DAYS).toBe(7);
    expect(validateEnv({ ...validAuth, COURSE_TRASH_DAYS: "365" }).COURSE_TRASH_DAYS).toBe(365);

    for (const invalid of ["0", "-1", "oops", "1.2", "", "30d", " 30 ", "99999999999999999"]) {
      expect(() =>
        validateEnv({ ...validAuth, COURSE_TRASH_DAYS: invalid })
      ).toThrow(/COURSE_TRASH_DAYS/);
    }
  });

  it("reads MAX_UPLOAD_SIZE_MB, defaulting to 4", () => {
    expect(validateEnv(validAuth).MAX_UPLOAD_SIZE_MB).toBe(4);
    expect(validateEnv({ ...validAuth, MAX_UPLOAD_SIZE_MB: "" }).MAX_UPLOAD_SIZE_MB).toBe(4);
    expect(validateEnv({ ...validAuth, MAX_UPLOAD_SIZE_MB: "25" }).MAX_UPLOAD_SIZE_MB).toBe(25);
    expect(validateEnv({ ...validAuth, MAX_UPLOAD_SIZE_MB: "4.4" }).MAX_UPLOAD_SIZE_MB).toBe(4.4);
    for (const invalid of ["0", "-1", "4MB", "101", "Infinity"]) {
      expect(() => validateEnv({ ...validAuth, MAX_UPLOAD_SIZE_MB: invalid })).toThrow(
        /MAX_UPLOAD_SIZE_MB/
      );
    }
  });

  it("enables COURSE_TRASH_AUTO_PURGE only when explicitly set to 'true'", () => {
    expect(
      validateEnv({ ...validAuth, COURSE_TRASH_AUTO_PURGE: "true" })
        .COURSE_TRASH_AUTO_PURGE
    ).toBe(true);

    for (const value of ["false", "", "1", "yes", "TRUE"]) {
      expect(
        validateEnv({ ...validAuth, COURSE_TRASH_AUTO_PURGE: value })
          .COURSE_TRASH_AUTO_PURGE
      ).toBe(false);
    }
  });
});

describe("configuration templates and container build", () => {
  it("documents COURSE_TRASH_DAYS and opt-in COURSE_TRASH_AUTO_PURGE with serverless and retroactive warnings in .env.example", () => {
    const example = readFileSync(resolve(process.cwd(), ".env.example"), "utf8");

    expect(example).toMatch(/^COURSE_TRASH_DAYS=30\s*$/m);
    expect(example).toMatch(/^COURSE_TRASH_AUTO_PURGE=false\s*$/m);
    expect(example).toMatch(/in-process timer/i);
    expect(example).toMatch(/not reliable on serverless/i);
    expect(example).toMatch(/deleted earlier/i);
  });

  it("leaves AUTH_SECRET blank in .env.example with a generation command comment", () => {
    const example = readFileSync(resolve(process.cwd(), ".env.example"), "utf8");

    expect(example).toMatch(/^AUTH_SECRET=\s*$/m);
    expect(example).toMatch(/randomBytes\(32\)/);
    expect(example).not.toContain(EXAMPLE_SECRET);
  });

  it("does not bake a static AUTH_SECRET placeholder into the Dockerfile", () => {
    const dockerfile = readFileSync(resolve(process.cwd(), "Dockerfile"), "utf8");

    expect(dockerfile).not.toContain(BUILD_PLACEHOLDER_SECRET);
    expect(dockerfile).not.toMatch(/^\s*(ENV|ARG)\s+AUTH_SECRET\b/m);
    expect(dockerfile).toMatch(/randomBytes\(32\)/);
  });
});
