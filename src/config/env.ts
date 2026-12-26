import dotenv from "dotenv";
import path from "node:path";
import fs from "node:fs";
import { z } from "zod";

// Robustly locate server/.env regardless of process.cwd() (workspace root vs server folder)
const baseDir = typeof __dirname !== "undefined" ? __dirname : process.cwd();
const candidateEnvPaths = [
  path.resolve(baseDir, "../../.env"), // from src/config or dist/config to server/.env
  path.resolve(process.cwd(), "server/.env"), // when run from workspace root
  path.resolve(process.cwd(), ".env"), // when run from server folder
];

let envLoaded = false;
for (const envPath of candidateEnvPaths) {
  if (fs.existsSync(envPath)) {
    dotenv.config({ path: envPath });
    envLoaded = true;
    break;
  }
}

if (!envLoaded) {
  dotenv.config();
}

const PLACEHOLDER_REGEX = /<[^>]+>/;

const envSchema = z.object({
  PORT: z
    .string()
    .default("5000")
    .transform((val) => parseInt(val, 10)),
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  CLIENT_ORIGIN: z.string().default("http://localhost:5173"),
  TRUST_PROXY_HOPS: z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val.trim() === "") return undefined;
      const parsed = parseInt(val, 10);
      return Number.isFinite(parsed) && parsed >= 0 && parsed <= 5 ? parsed : undefined;
    }),
  MONGODB_URI: z
    .string()
    .min(1, { message: "MONGODB_URI is required and cannot be empty" })
    .refine((val) => !PLACEHOLDER_REGEX.test(val), {
      message:
        "MONGODB_URI contains unreplaced template placeholders (e.g. <username>, <password>)",
    }),
  JWT_SECRET: z
    .string()
    .min(32, {
      message: "JWT_SECRET is required and must be at least 32 characters long",
    }),
  ACCESS_TOKEN_EXPIRES_IN: z.string().trim().min(1).default("15m"),
  REFRESH_TOKEN_EXPIRES_IN: z.string().trim().min(1).default("30d"),
  REFRESH_SESSION_ABSOLUTE_EXPIRES_IN: z.string().trim().min(1).default("90d"),
  COOKIE_SAME_SITE: z.enum(["lax", "strict", "none"]).optional(),
  COOKIE_DOMAIN: z.string().trim().min(1).optional(),
  ACTIVE_ENQUIRY_STATUSES: z
    .string()
    .default("ACTIVE")
    .transform((val) =>
      val
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean),
    ),
  GOOGLE_CLIENT_ID: z.string().optional(),
  FIREBASE_PROJECT_ID: z.string().trim().min(1).optional(),
  FIREBASE_CLIENT_EMAIL: z.string().trim().min(1).optional(),
  FIREBASE_PRIVATE_KEY: z.string().trim().min(1).optional(),
  FIREBASE_SERVICE_ACCOUNT_JSON: z.string().trim().min(1).optional(),
  FIREBASE_SERVICE_ACCOUNT_PATH: z.string().trim().min(1).optional(),
  FIREBASE_WEB_PROJECT_ID: z.string().trim().min(1).optional(),
  ALLOW_LOCALHOST_PUSH: z.string().optional(),
  ALLOW_PROD_PUSH_FROM_DEV: z.string().optional(),
  NOTIFICATION_RETENTION_DAYS: z
    .string()
    .default("90")
    .transform((val) => {
      const parsed = parseInt(val, 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 90;
    }),
  NOTIFICATION_SCHEDULER_ENABLED: z.string().optional(),
  SCHEDULER_POLL_INTERVAL_MS: z
    .string()
    .default("20000")
    .transform((val) => {
      const parsed = parseInt(val, 10);
      return Number.isFinite(parsed) && parsed >= 5000 && parsed <= 120000 ? parsed : 20000;
    }),
  SCHEDULER_BATCH_SIZE: z
    .string()
    .default("50")
    .transform((val) => {
      const parsed = parseInt(val, 10);
      return Number.isFinite(parsed) && parsed >= 10 && parsed <= 200 ? parsed : 50;
    }),
  // Lead Automation — Phase 1: SerpApi Integration (feature-flagged, safe defaults)
  SERPAPI_API_KEY: z
    .string()
    .trim()
    .optional()
    .transform((val) => (val && val.length > 0 ? val : undefined)),
  LEAD_AUTOMATION_ENABLED: z
    .string()
    .default("false")
    .transform((val) => val.trim().toLowerCase() === "true"),
  LEAD_AUTOMATION_DRY_RUN: z
    .string()
    .default("true")
    .transform((val) => val.trim().toLowerCase() !== "false"),
  LEAD_AUTOMATION_AUTO_IMPORT: z
    .string()
    .default("false")
    .transform((val) => val.trim().toLowerCase() === "true"),
  LEAD_AUTOMATION_SCHEDULER_ENABLED: z
    .string()
    .default("false")
    .transform((val) => val.trim().toLowerCase() === "true"),
  SERPAPI_TARGET_CITY: z.string().trim().min(1).default("Delhi NCR"),
  SERPAPI_MAX_SEARCHES_PER_RUN: z
    .string()
    .default("1")
    .transform((val) => {
      const parsed = parseInt(val, 10);
      return Number.isFinite(parsed) && parsed >= 1 && parsed <= 5 ? parsed : 1;
    }),
  SERPAPI_DAILY_LIMIT: z
    .string()
    .default("6")
    .transform((val) => {
      const parsed = parseInt(val, 10);
      return Number.isFinite(parsed) && parsed >= 0 && parsed <= 250 ? parsed : 6;
    }),
  SERPAPI_HOURLY_LIMIT: z
    .string()
    .default("50")
    .transform((val) => {
      const parsed = parseInt(val, 10);
      return Number.isFinite(parsed) && parsed >= 0 && parsed <= 50 ? parsed : 50;
    }),
  SERPAPI_MONTHLY_LIMIT: z
    .string()
    .default("220")
    .transform((val) => {
      const parsed = parseInt(val, 10);
      return Number.isFinite(parsed) && parsed >= 0 && parsed <= 250 ? parsed : 220;
    }),
  LEAD_AUTOMATION_INTERVAL_HOURS: z
    .string()
    .default("1")
    .transform((val) => {
      const parsed = parseInt(val, 10);
      return Number.isFinite(parsed) && parsed >= 1 && parsed <= 24 ? parsed : 1;
    }),
  LEAD_AUTOMATION_TIMEZONE: z.string().trim().min(1).default("Asia/Kolkata"),
  LEAD_AUTOMATION_ASSIGNMENT_MODE: z
    .string()
    .default("UNASSIGNED")
    .transform(() => "UNASSIGNED" as const),
});

const parseEnv = () => {
  const result = envSchema.safeParse(process.env);
  if (!result.success) {
    console.error("\n======================================================");
    console.error("[Neuways CRM] Fatal Configuration Error");
    console.error("======================================================");
    for (const [key, issues] of Object.entries(result.error.format())) {
      if (
        key !== "_errors" &&
        issues &&
        "_errors" in issues &&
        Array.isArray(issues._errors)
      ) {
        console.error(`- ${key}: ${issues._errors.join(", ")}`);
      }
    }
    console.error("\nAction Required:");
    console.error(
      "1. Ensure server/.env exists (copy from server/.env.example).",
    );
    console.error(
      "2. Provide a valid MongoDB Atlas connection string for MONGODB_URI.",
    );
    console.error("3. Provide a secure JWT_SECRET of at least 32 characters.");
    console.error(
      "4. Replace all placeholder tokens like <username> and <password>.\n",
    );
    process.exit(1);
  }
  return result.data;
};

export const env = parseEnv();
