import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { z } from 'zod';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRootEnvPath = path.resolve(currentDir, '../../../../.env');

export function loadDotEnv(): void {
  dotenv.config({ path: repoRootEnvPath });
  dotenv.config();
}

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    HOST: z.string().trim().min(1).default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    REDIS_URL: z
      .string()
      .trim()
      .url()
      .refine(
        (value) => value.startsWith('redis://') || value.startsWith('rediss://'),
        'REDIS_URL must start with redis:// or rediss://',
      )
      .optional(),
    REDIS_CONNECT_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5000),
    LOCK_LEASE_TTL_MS: z.coerce.number().int().min(1000).max(3_600_000).default(120_000),
    LOCK_RENEW_INTERVAL_MS: z.coerce.number().int().min(250).max(1_800_000).default(20_000),
    AGENT_HEARTBEAT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(3_600_000).default(90_000),
    MCP_MAX_BODY_SIZE: z.string().trim().min(1).default('256kb'),
    MCP_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
    MCP_RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).max(100_000).default(120),
    MCP_ALLOWED_HOSTS: z.string().trim().default('127.0.0.1,localhost,::1'),
    MCP_ALLOWED_ORIGINS: z.string().trim().default(''),
    REQUIRE_HTTPS: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production' && !data.REDIS_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['REDIS_URL'],
        message: 'REDIS_URL is required in production',
      });
    }
    if (data.LOCK_RENEW_INTERVAL_MS >= data.LOCK_LEASE_TTL_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['LOCK_RENEW_INTERVAL_MS'],
        message: 'LOCK_RENEW_INTERVAL_MS must be less than LOCK_LEASE_TTL_MS',
      });
    }
  })
  .transform((data) => ({
    ...data,
    REDIS_URL: data.REDIS_URL ?? 'redis://127.0.0.1:6379',
  }));

export type AppEnv = z.output<typeof envSchema>;

export function parseEnv(rawEnv: NodeJS.ProcessEnv = process.env): AppEnv {
  const result = envSchema.safeParse(rawEnv);

  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formatted}`);
  }

  return result.data;
}
