import { z } from "zod";

const AUTH_SECRET_GENERATE_HINT =
  'Generate a real secret with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"';

const DISALLOWED_AUTH_SECRETS = new Set([
  "replace-with-32-byte-random-hex-string",
  "build-only-placeholder-secret-32chars",
]);

const envSchema = z.object({
  // Required
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
  AUTH_SECRET: z
    .string({
      error: `AUTH_SECRET is required and must be at least 32 characters. ${AUTH_SECRET_GENERATE_HINT}`,
    })
    .refine((value) => value.trim().length >= 32, {
      message: `AUTH_SECRET must be at least 32 characters. ${AUTH_SECRET_GENERATE_HINT}`,
    })
    .refine((value) => !DISALLOWED_AUTH_SECRETS.has(value.trim().toLowerCase()), {
      message: `AUTH_SECRET must not use a known placeholder or example value. ${AUTH_SECRET_GENERATE_HINT}`,
    }),
  AUTH_GOOGLE_ID: z.string().optional(),
  AUTH_GOOGLE_SECRET: z.string().optional(),
  AUTH_GITHUB_ID: z.string().optional(),
  AUTH_GITHUB_SECRET: z.string().optional(),

  // Optional with defaults
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),
  AI_PROVIDER: z.string().default("openai"),

  // Optional AI keys (no default)
  OPENAI_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  OPENROUTER_API_KEY: z.string().optional(),
  GROQ_API_KEY: z.string().optional(),
  CEREBRAS_API_KEY: z.string().optional(),
  AI_MODEL: z.string().optional(),

  // Optional storage vars (no default)
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),

  // Storage provider
  STORAGE_PROVIDER: z.enum(["local", "s3"]).default("local"),

  // Largest file a student may upload, in MB
  MAX_UPLOAD_SIZE_MB: z
    .string()
    .default("")
    .transform((value) => (value.trim() === "" ? 4 : Number(value)))
    .refine((mb) => mb >= 0.1 && mb <= 100, {
      message: "MAX_UPLOAD_SIZE_MB must be a number from 0.1 to 100",
    }),

  // Queue
  QUEUE_ENABLED: z.string().default("false").transform(v => v === "true"),
  REDIS_URL: z.string().optional(),

  // AI rate limiting
  AI_RATE_LIMIT_ENABLED: z.string().default("true").transform(v => v === "true"),

  // Course intake rounds; hard ceiling of 5 also applies in the API.
  DIAGNOSTIC_MAX_ITERATIONS: z.string().default("5").transform((v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? Math.min(n, 5) : 5;
  }),

  // Email
  EMAIL_PROVIDER: z.enum(["console", "sendgrid", "ses", "resend"]).default("console"),
  EMAIL_FROM_ADDRESS: z.string().optional(),
  ADMIN_EMAIL: z.string().optional(),
  SENDGRID_API_KEY: z.string().optional(),
  RESEND_API_KEY: z.string().optional(),
  AWS_REGION: z.string().optional(),

  // App
  APP_URL: z.string().default("http://localhost:3000"),
  APP_NAME: z.string().default("Kantigo"),

  // YouTube
  YOUTUBE_API_KEY: z.string().optional(),

  // Axiom logging
  NEXT_PUBLIC_AXIOM_DATASET: z.string().optional(),
  NEXT_PUBLIC_AXIOM_TOKEN: z.string().optional(),

  // Course trash retention & opt-in automatic purging
  COURSE_TRASH_DAYS: z
    .string()
    .default("30")
    .refine(
      (value) => {
        if (!/^\d+$/.test(value)) return false;
        const days = Number(value);
        if (!Number.isSafeInteger(days) || days < 1) return false;
        const ms = days * 86_400_000;
        return (
          Number.isFinite(new Date(Date.now() + ms).getTime()) &&
          Number.isFinite(new Date(Date.now() - ms).getTime())
        );
      },
      { message: "COURSE_TRASH_DAYS must be a positive integer" }
    )
    .transform((value) => Number(value)),
  COURSE_TRASH_AUTO_PURGE: z
    .string()
    .default("false")
    .transform((v) => v === "true"),

  // Optional test DB
  MONGODB_URI_TEST: z.string().optional(),
});

export function validateEnv(source: NodeJS.ProcessEnv = process.env) {
  const result = envSchema.safeParse(source);

  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");

    throw new Error(
      `Environment validation failed:\n${formatted}\n\nCheck your .env file.`
    );
  }

  return result.data;
}

export const env = validateEnv();

export type Env = z.infer<typeof envSchema>;
