import { z } from "zod";

const bool = z.enum(["true", "false"]).transform((v) => v === "true");

const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    API_PORT: z.coerce.number().int().positive().default(4000),
    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
    JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters (use 32+ random bytes)"),
    APP_ORIGIN: z.url(),
    COOKIE_SECURE: bool.default(false),

    /** local: files on disk (zero setup). s3: any S3-compatible store, e.g. Cloudflare R2. */
    STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
    LOCAL_STORAGE_DIR: z.string().min(1).default("./data/uploads"),
    S3_ENDPOINT: z.url().optional(),
    S3_REGION: z.string().default("auto"),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    S3_BUCKET: z.string().optional(),
    S3_FORCE_PATH_STYLE: bool.default(false),

    /** Any OpenAI-compatible chat API. Default: Groq's free tier. Ollama works too (local). */
    LLM_BASE_URL: z.url().default("https://api.groq.com/openai/v1"),
    LLM_MODEL: z.string().min(1).default("openai/gpt-oss-120b"),
    /** Optional: without it, answers fall back to showing the matching passages. */
    LLM_API_KEY: z
      .string()
      .optional()
      .transform((v) => v || undefined),
  })
  .superRefine((env, ctx) => {
    if (env.STORAGE_DRIVER !== "s3") return;
    for (const key of ["S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET"] as const) {
      if (!env[key])
        ctx.addIssue({ code: "custom", path: [key], message: `${key} is required when STORAGE_DRIVER=s3` });
    }
  });

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  // Name the variables that are wrong, never print their values.
  console.error("Invalid environment configuration:");
  for (const issue of parsed.error.issues) {
    console.error(`  ${issue.path.join(".")}: ${issue.message}`);
  }
  process.exit(1);
}

export const config = parsed.data;
