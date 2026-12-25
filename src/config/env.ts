import { z } from "zod";

/**
 * Central, fail-fast environment validation (SYSTEM_ARCHITECTURE §12, ADR-017).
 * Modules must import `config` from here — never read process.env directly.
 * Foundation scope (Prompt 06): server must boot for /health without a DB.
 * MONGODB_URI / BETTER_AUTH_* become strictly required with Prompt 08.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  MONGODB_URI: z
    .string()
    .refine(
      (v) => v.startsWith("mongodb://") || v.startsWith("mongodb+srv://"),
      "MONGODB_URI must be a MongoDB connection string",
    )
    .optional(),
  MONGODB_DB: z.string().min(1).optional(),
  BETTER_AUTH_SECRET: z.string().min(32).optional(),
  BETTER_AUTH_URL: z.string().url().optional(),
  CLIENT_ORIGIN: z.string().url().optional(),
});

function loadConfig() {
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  const env = parsed.data;
  if (env.NODE_ENV === "production" && !env.MONGODB_URI) {
    throw new Error(
      "Invalid environment configuration: MONGODB_URI is required in production",
    );
  }
  return {
    nodeEnv: env.NODE_ENV,
    isProduction: env.NODE_ENV === "production",
    port: env.PORT,
    mongoUri: env.MONGODB_URI,
    mongoDb: env.MONGODB_DB,
    betterAuthSecret: env.BETTER_AUTH_SECRET,
    betterAuthUrl: env.BETTER_AUTH_URL,
    clientOrigin: env.CLIENT_ORIGIN,
  };
}

export const config = loadConfig();
export type AppConfig = ReturnType<typeof loadConfig>;
