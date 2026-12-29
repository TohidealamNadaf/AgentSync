import http from 'node:http';
import { createApp } from './app.js';
import { loadDotEnv, parseEnv } from './config/env.js';
import { createAgentRegistryService } from './domain/agents/agent-registry.service.js';
import { createCredentialService } from './domain/auth/credential.service.js';
import {
  createDistributedLockService,
  createTaskReservationService,
} from './domain/locking/index.js';
import { createTaskRegistryService } from './domain/tasks/task-registry.service.js';
import { createLogger } from './infrastructure/logger.js';
import { createRedisService } from './infrastructure/redis.js';

function parseCsvList(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

async function bootstrap(): Promise<void> {
  loadDotEnv();
  const env = parseEnv();
  const logger = createLogger(env);

  const redis = createRedisService({
    url: env.REDIS_URL,
    connectTimeoutMs: env.REDIS_CONNECT_TIMEOUT_MS,
    logger,
  });

  try {
    await redis.connect();
  } catch (error) {
    logger.warn(
      { err: error },
      'Initial Redis connection failed; server will start in degraded mode and retry in background',
    );
  }

  const credentialService = createCredentialService({ redis, logger });
  const agentRegistry = createAgentRegistryService({
    redis,
    logger,
    heartbeatTimeoutMs: env.AGENT_HEARTBEAT_TIMEOUT_MS,
  });
  const taskRegistry = createTaskRegistryService({ redis, logger });
  const lockService = createDistributedLockService({
    redis,
    logger,
    defaultLeaseTtlMs: env.LOCK_LEASE_TTL_MS,
  });
  const reservationService = createTaskReservationService({ redis, logger });

  const app = createApp({
    logger,
    redis,
    mcp: {
      credentialService,
      agentRegistry,
      taskRegistry,
      lockService,
      reservationService,
      defaultLeaseTtlMs: env.LOCK_LEASE_TTL_MS,
      renewIntervalMs: env.LOCK_RENEW_INTERVAL_MS,
      maxBodySize: env.MCP_MAX_BODY_SIZE,
      allowedHosts: parseCsvList(env.MCP_ALLOWED_HOSTS),
      allowedOrigins: parseCsvList(env.MCP_ALLOWED_ORIGINS),
      requireHttps: env.REQUIRE_HTTPS,
      rateLimitWindowMs: env.MCP_RATE_LIMIT_WINDOW_MS,
      rateLimitMaxRequests: env.MCP_RATE_LIMIT_MAX_REQUESTS,
    },
  });

  const server = http.createServer(app);

  let isShuttingDown = false;

  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;

    logger.info({ signal }, 'Graceful shutdown initiated');

    const forceExitTimer = setTimeout(() => {
      logger.error('Graceful shutdown timed out; forcing process exit');
      process.exit(1);
    }, 10_000);
    forceExitTimer.unref();

    try {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
      });
      logger.info('HTTP server closed');
    } catch (error) {
      logger.error({ err: error }, 'Error closing HTTP server');
      exitCode = 1;
    }

    await redis.disconnect();
    clearTimeout(forceExitTimer);
    logger.info('Graceful shutdown completed');
    process.exit(exitCode);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT', 0);
  });

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM', 0);
  });

  process.on('unhandledRejection', (reason) => {
    logger.fatal({ err: reason }, 'Unhandled promise rejection');
    void shutdown('unhandledRejection', 1);
  });

  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error }, 'Uncaught exception');
    void shutdown('uncaughtException', 1);
  });

  server.listen(env.PORT, env.HOST, () => {
    logger.info({ host: env.HOST, port: env.PORT }, 'AgentSync server listening');
  });
}

void bootstrap();
