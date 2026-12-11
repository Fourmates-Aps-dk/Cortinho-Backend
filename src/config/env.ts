import dotenv from "dotenv";
import { z } from "zod";

// Load .env at module init time (before env vars are read). Not under NODE_ENV=test: integration tests get only
// .env.test (via --env-file), so real secrets in .env can never reach a test run.
if (process.env.NODE_ENV !== "test") dotenv.config();

export const envSchema = z.object({
  NODE_ENV:            z.enum(["development", "production", "test"]).default("development"),
  PORT:                z.coerce.number().default(3001),
  DATABASE_URL:        z.string().min(1, "DATABASE_URL is required"),
  CLERK_INSTANCE:      z.string().min(1, "CLERK_INSTANCE is required"),
  CLERK_WEBHOOK_SECRET: z.string().min(1, "CLERK_WEBHOOK_SECRET is required"),

  // CORS — comma-separated list of allowed origins
  ALLOWED_ORIGINS: z.string().default("http://localhost:3000"),

  // Rate limiting
  RATE_LIMIT_WINDOW_MS: z.coerce.number().default(60_000),   // 1 minute
  RATE_LIMIT_MAX:       z.coerce.number().default(120),      // requests per window
  AI_RATE_LIMIT_MAX:    z.coerce.number().default(10),       // AI scan is expensive
  PSA_RATE_LIMIT_MAX:   z.coerce.number().default(10),       // PSA free tier is 100 calls/day
  COMPS_DAILY_MAX:      z.coerce.number().default(1000),   // all anonymous /public/comps requests per day
  CGC_RATE_LIMIT_MAX:   z.coerce.number().default(10),       // parse.bot bills per call

  // Redis (optional — falls back to in-process memory store)
  REDIS_URL: z.string().optional(),

  // Cloudflare R2 (card image uploads). All five required for uploads; unset = /upload/presigned returns 503 "not configured"
  R2_ENDPOINT:         z.string().url().refine((u) => new URL(u).pathname === "/", "must not include the bucket name/path").optional(),  // https://<account>.r2.cloudflarestorage.com
  R2_ACCESS_KEY:       z.string().min(1).optional(),
  R2_SECRET_KEY:       z.string().min(1).optional(),
  R2_BUCKET_NAME:      z.string().min(1).optional(),
  R2_PUBLIC_URL:       z.string().url().optional(),  // public bucket / custom domain base URL

  // Secrets
  PRICECHARTING_TOKEN: z.string().optional(),
  JUSTTCG_API_KEY:     z.string().optional(),  // TCG prices (raw + graded); free tier is non-commercial evaluation only
  PSA_API_TOKEN:       z.string().optional(),
  PARSE_API_KEY:       z.string().optional(),
  // Web Push (VAPID). Generate once: npx web-push generate-vapid-keys. Unset = in-app notifications only.
  VAPID_PUBLIC_KEY:    z.string().optional(),
  VAPID_PRIVATE_KEY:   z.string().optional(),
  VAPID_SUBJECT:       z.string().default("mailto:dev@cortinho.app"), // contact for push services
  CRON_SECRET:         z.string().min(32).optional(), // shared secret for POST /internal/price-snapshot
  SENTRY_DSN:          z.string().url().optional(), // error tracking; disabled when unset
  PARSE_CGC_SCRAPER_ID: z.string().default("139b9b93-f52f-4c61-824f-4b9e918d0aa1"),

  // MCP server (/mcp). Off unless MCP_ENABLED=true; then the three required vars below must be set.
  MCP_ENABLED:         z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  MCP_RESOURCE_URL:    z.string().url().optional(),  // canonical /mcp URL; also the required token audience
  MCP_ALLOWED_ORIGINS: z.string().default("https://claude.ai,https://chatgpt.com"),
  MCP_PUBLIC:          z.enum(["true", "false"]).default("false").transform((v) => v === "true"), // acknowledges open access in production
  MCP_ALLOWED_USERS:   z.string().regex(/^\s*\d+(\s*,\s*\d+)*\s*$/, "comma-separated numeric user ids").optional(),
  CLERK_SECRET_KEY:      z.string().min(1).optional(),
  CLERK_PUBLISHABLE_KEY: z.string().min(1).optional(),
}).superRefine((e, ctx) => {
  if (!e.MCP_ENABLED) return;
  if (e.NODE_ENV === "production" && !e.MCP_ALLOWED_USERS && !e.MCP_PUBLIC) {
    ctx.addIssue({ code: "custom", path: ["MCP_ALLOWED_USERS"], message: "Set MCP_ALLOWED_USERS, or MCP_PUBLIC=true to open MCP to every user" });
  }
  for (const k of ["MCP_RESOURCE_URL", "CLERK_SECRET_KEY", "CLERK_PUBLISHABLE_KEY"] as const) {
    if (!e[k]) ctx.addIssue({ code: "custom", path: [k], message: `${k} is required when MCP_ENABLED=true` });
  }
});

export type Env = z.infer<typeof envSchema>;

function parseEnv(): Env {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Environment validation failed:\n${issues}`);
  }
  return result.data;
}

export const env = parseEnv();
