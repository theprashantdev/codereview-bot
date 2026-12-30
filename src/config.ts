import { z } from 'zod'
import { ConfigurationError } from './errors'
import type { LogLevel } from './utils/logger'

export interface AppLimits {
  maxWebhookBodyBytes: number
  maxQueueDepth: number
  maxStoredJobs: number
  maxAttempts: number
  jobLeaseMs: number
  jobTimeoutMs: number
  aiTimeoutMs: number
  githubTimeoutMs: number
  baseBackoffMs: number
  maxBackoffMs: number
  maxRetryAfterMs: number
  maxDiffPages: number
  maxDiffFiles: number
  maxDiffChars: number
  maxIncludedFiles: number
  maxFilePatchChars: number
  maxReviewPages: number
  aiMaxTokens: number
  shutdownTimeoutMs: number
  pollIntervalMs: number
}

export interface AppConfig {
  port: number
  logLevel: LogLevel
  dataDir: string
  analysisPolicyVersion: string
  botLogin: string
  githubAppId: string
  githubPrivateKey: string
  githubWebhookSecret: string
  openrouterApiKey: string
  openrouterModel: string
  limits: AppLimits
}

const DEFAULT_LIMITS: AppLimits = {
  maxWebhookBodyBytes: 1_048_576,
  maxQueueDepth: 100,
  maxStoredJobs: 500,
  maxAttempts: 3,
  jobLeaseMs: 120_000,
  jobTimeoutMs: 90_000,
  aiTimeoutMs: 30_000,
  githubTimeoutMs: 15_000,
  baseBackoffMs: 1_000,
  maxBackoffMs: 30_000,
  maxRetryAfterMs: 60_000,
  maxDiffPages: 5,
  maxDiffFiles: 500,
  maxDiffChars: 12_000,
  maxIncludedFiles: 50,
  maxFilePatchChars: 4_000,
  maxReviewPages: 3,
  aiMaxTokens: 1_500,
  shutdownTimeoutMs: 10_000,
  pollIntervalMs: 1_000,
}

export function createDefaultLimits(overrides: Partial<AppLimits> = {}): AppLimits {
  return { ...DEFAULT_LIMITS, ...overrides }
}

const intEnv = (defaultValue: number, min: number, max: number) =>
  z.preprocess(
    (v) => (v === undefined || v === '' ? defaultValue : Number(v)),
    z.number().int().min(min).max(max)
  )

const EnvSchema = z.object({
  PORT: intEnv(3000, 1, 65535),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  DATA_DIR: z.string().trim().min(1).default('./data'),
  ANALYSIS_POLICY_VERSION: z
    .string()
    .trim()
    .min(1)
    .max(32)
    .regex(/^[A-Za-z0-9._-]+$/, 'ANALYSIS_POLICY_VERSION contains invalid characters')
    .default('v1'),
  BOT_LOGIN: z
    .string()
    .trim()
    .min(1, 'BOT_LOGIN is required for trusted review reconciliation')
    .max(80)
    .regex(/^[A-Za-z0-9-]+(\[bot\])?$/, 'BOT_LOGIN contains invalid characters'),
  GITHUB_APP_ID: z.string().trim().min(1, 'GITHUB_APP_ID is required'),
  GITHUB_PRIVATE_KEY: z.string().trim().min(1, 'GITHUB_PRIVATE_KEY is required'),
  GITHUB_WEBHOOK_SECRET: z.string().trim().min(1, 'GITHUB_WEBHOOK_SECRET is required'),
  OPENROUTER_API_KEY: z.string().trim().min(1, 'OPENROUTER_API_KEY is required'),
  OPENROUTER_MODEL: z.string().trim().min(1).max(120).default('openai/gpt-4o-mini'),
  MAX_WEBHOOK_BODY_BYTES: intEnv(DEFAULT_LIMITS.maxWebhookBodyBytes, 1024, 10_485_760),
  MAX_QUEUE_DEPTH: intEnv(DEFAULT_LIMITS.maxQueueDepth, 1, 10_000),
  MAX_STORED_JOBS: intEnv(DEFAULT_LIMITS.maxStoredJobs, 10, 50_000),
  MAX_ATTEMPTS: intEnv(DEFAULT_LIMITS.maxAttempts, 1, 10),
  JOB_LEASE_MS: intEnv(DEFAULT_LIMITS.jobLeaseMs, 1000, 900_000),
  JOB_TIMEOUT_MS: intEnv(DEFAULT_LIMITS.jobTimeoutMs, 1000, 600_000),
  AI_TIMEOUT_MS: intEnv(DEFAULT_LIMITS.aiTimeoutMs, 1000, 180_000),
  GITHUB_TIMEOUT_MS: intEnv(DEFAULT_LIMITS.githubTimeoutMs, 1000, 120_000),
  BASE_BACKOFF_MS: intEnv(DEFAULT_LIMITS.baseBackoffMs, 10, 60_000),
  MAX_BACKOFF_MS: intEnv(DEFAULT_LIMITS.maxBackoffMs, 100, 300_000),
  MAX_RETRY_AFTER_MS: intEnv(DEFAULT_LIMITS.maxRetryAfterMs, 100, 600_000),
  MAX_DIFF_PAGES: intEnv(DEFAULT_LIMITS.maxDiffPages, 1, 30),
  MAX_DIFF_FILES: intEnv(DEFAULT_LIMITS.maxDiffFiles, 1, 3_000),
  MAX_DIFF_CHARS: intEnv(DEFAULT_LIMITS.maxDiffChars, 500, 100_000),
  MAX_INCLUDED_FILES: intEnv(DEFAULT_LIMITS.maxIncludedFiles, 1, 500),
  MAX_FILE_PATCH_CHARS: intEnv(DEFAULT_LIMITS.maxFilePatchChars, 200, 50_000),
  MAX_REVIEW_PAGES: intEnv(DEFAULT_LIMITS.maxReviewPages, 1, 10),
  AI_MAX_TOKENS: intEnv(DEFAULT_LIMITS.aiMaxTokens, 100, 8_192),
  SHUTDOWN_TIMEOUT_MS: intEnv(DEFAULT_LIMITS.shutdownTimeoutMs, 500, 60_000),
  POLL_INTERVAL_MS: intEnv(DEFAULT_LIMITS.pollIntervalMs, 50, 60_000),
})

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env)
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ')
    throw new ConfigurationError(`Invalid environment configuration: ${details}`)
  }

  const data = parsed.data
  return {
    port: data.PORT,
    logLevel: data.LOG_LEVEL,
    dataDir: data.DATA_DIR,
    analysisPolicyVersion: data.ANALYSIS_POLICY_VERSION,
    botLogin: data.BOT_LOGIN,
    githubAppId: data.GITHUB_APP_ID,
    githubPrivateKey: data.GITHUB_PRIVATE_KEY.replace(/\\n/g, '\n'),
    githubWebhookSecret: data.GITHUB_WEBHOOK_SECRET,
    openrouterApiKey: data.OPENROUTER_API_KEY,
    openrouterModel: data.OPENROUTER_MODEL,
    limits: {
      maxWebhookBodyBytes: data.MAX_WEBHOOK_BODY_BYTES,
      maxQueueDepth: data.MAX_QUEUE_DEPTH,
      maxStoredJobs: data.MAX_STORED_JOBS,
      maxAttempts: data.MAX_ATTEMPTS,
      jobLeaseMs: data.JOB_LEASE_MS,
      jobTimeoutMs: data.JOB_TIMEOUT_MS,
      aiTimeoutMs: data.AI_TIMEOUT_MS,
      githubTimeoutMs: data.GITHUB_TIMEOUT_MS,
      baseBackoffMs: data.BASE_BACKOFF_MS,
      maxBackoffMs: data.MAX_BACKOFF_MS,
      maxRetryAfterMs: data.MAX_RETRY_AFTER_MS,
      maxDiffPages: data.MAX_DIFF_PAGES,
      maxDiffFiles: data.MAX_DIFF_FILES,
      maxDiffChars: data.MAX_DIFF_CHARS,
      maxIncludedFiles: data.MAX_INCLUDED_FILES,
      maxFilePatchChars: data.MAX_FILE_PATCH_CHARS,
      maxReviewPages: data.MAX_REVIEW_PAGES,
      aiMaxTokens: data.AI_MAX_TOKENS,
      shutdownTimeoutMs: data.SHUTDOWN_TIMEOUT_MS,
      pollIntervalMs: data.POLL_INTERVAL_MS,
    },
  }
}
