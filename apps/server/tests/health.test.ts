import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parseEnv } from '../src/config/env.js';
import { createLogger } from '../src/infrastructure/logger.js';

function createTestLogger() {
  return createLogger({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
}

describe('GET /health', () => {
  it('returns 200 and ok status when Redis is connected', async () => {
    const checkHealth = vi.fn().mockResolvedValue({
      status: 'up' as const,
      latencyMs: 1.42,
    });

    const app = createApp({
      logger: createTestLogger(),
      redis: { checkHealth },
    });

    const response = await request(app).get('/health');

    expect(response.status).toBe(200);
    expect(checkHealth).toHaveBeenCalledOnce();
    expect(response.body).toMatchObject({
      status: 'ok',
      service: 'agentsync-server',
      checks: {
        server: { status: 'up' },
        redis: { status: 'up', latencyMs: 1.42 },
      },
    });
    expect(typeof response.body.timestamp).toBe('string');
    expect(Number.isNaN(Date.parse(response.body.timestamp))).toBe(false);
    expect(typeof response.body.uptimeSeconds).toBe('number');
    expect(response.body.uptimeSeconds).toBeGreaterThanOrEqual(0);
  });

  it('returns 503 and degraded status when Redis is unavailable', async () => {
    const checkHealth = vi.fn().mockResolvedValue({
      status: 'down' as const,
      latencyMs: null,
      error: 'Redis client is not ready (status: reconnecting)',
    });

    const app = createApp({
      logger: createTestLogger(),
      redis: { checkHealth },
    });

    const response = await request(app).get('/health');

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      status: 'degraded',
      service: 'agentsync-server',
      checks: {
        server: { status: 'up' },
        redis: {
          status: 'down',
          latencyMs: null,
          error: 'Redis client is not ready (status: reconnecting)',
        },
      },
    });
  });
});

describe('Centralized error handling', () => {
  it('returns structured 404 response for unknown routes', async () => {
    const app = createApp({
      logger: createTestLogger(),
      redis: {
        checkHealth: vi.fn().mockResolvedValue({ status: 'up' as const, latencyMs: 1 }),
      },
    });

    const response = await request(app).get('/does-not-exist');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found: GET /does-not-exist',
      },
    });
  });
});

describe('Environment validation', () => {
  it('parses valid environment variables with defaults', () => {
    const env = parseEnv({
      NODE_ENV: 'development',
      PORT: '4000',
    });

    expect(env).toEqual({
      NODE_ENV: 'development',
      HOST: '127.0.0.1',
      PORT: 4000,
      LOG_LEVEL: 'info',
      REDIS_URL: 'redis://127.0.0.1:6379',
      REDIS_CONNECT_TIMEOUT_MS: 5000,
      LOCK_LEASE_TTL_MS: 120_000,
      LOCK_RENEW_INTERVAL_MS: 20_000,
      AGENT_HEARTBEAT_TIMEOUT_MS: 90_000,
      MCP_MAX_BODY_SIZE: '256kb',
      MCP_RATE_LIMIT_WINDOW_MS: 60_000,
      MCP_RATE_LIMIT_MAX_REQUESTS: 120,
      MCP_ALLOWED_HOSTS: '127.0.0.1,localhost,::1',
      MCP_ALLOWED_ORIGINS: '',
      REQUIRE_HTTPS: false,
    });
  });

  it('rejects LOCK_RENEW_INTERVAL_MS greater than or equal to LOCK_LEASE_TTL_MS', () => {
    expect(() =>
      parseEnv({
        LOCK_LEASE_TTL_MS: '10000',
        LOCK_RENEW_INTERVAL_MS: '10000',
      }),
    ).toThrow(/LOCK_RENEW_INTERVAL_MS must be less than LOCK_LEASE_TTL_MS/);
  });

  it('rejects invalid port values', () => {
    expect(() => parseEnv({ PORT: 'not-a-number' })).toThrow(/Invalid environment configuration/);
  });

  it('requires REDIS_URL in production', () => {
    expect(() => parseEnv({ NODE_ENV: 'production' })).toThrow(/REDIS_URL is required in production/);
  });
});
