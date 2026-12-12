import { z } from "zod";

const bool = z.enum(["true", "false"]).transform((v) => v === "true");

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  API_PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters (use 32+ random bytes)"),
  APP_ORIGIN: z.url(),
  COOKIE_SECURE: bool.default(false),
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
