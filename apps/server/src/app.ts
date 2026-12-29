import express, { type Express } from 'express';
import type { AgentRegistryService } from './domain/agents/agent-registry.service.js';
import type { CredentialService } from './domain/auth/credential.service.js';
import type {
  DistributedLockService,
  TaskReservationService,
} from './domain/locking/index.js';
import type { TaskRegistryService } from './domain/tasks/task-registry.service.js';
import type { AppLogger } from './infrastructure/logger.js';
import type { RedisService } from './infrastructure/redis.js';
import { createErrorHandler } from './middleware/error-handler.js';
import { notFoundHandler } from './middleware/not-found.js';
import { createRequestLogger } from './middleware/request-logger.js';
import { createHealthRouter } from './routes/health.routes.js';
import { createMcpRouter } from './routes/mcp.routes.js';

export interface McpAppConfig {
  credentialService: CredentialService;
  agentRegistry: AgentRegistryService;
  taskRegistry: TaskRegistryService;
  lockService: DistributedLockService;
  reservationService: TaskReservationService;
  defaultLeaseTtlMs: number;
  renewIntervalMs: number;
  maxBodySize: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  requireHttps: boolean;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
}

export interface CreateAppOptions {
  logger: AppLogger;
  redis: Pick<RedisService, 'checkHealth'>;
  mcp?: McpAppConfig;
}

export function createApp(options: CreateAppOptions): Express {
  const app = express();

  app.disable('x-powered-by');
  app.use(createRequestLogger(options.logger));

  app.use(createHealthRouter({ redis: options.redis }));

  if (options.mcp) {
    app.use(
      createMcpRouter({
        logger: options.logger,
        ...options.mcp,
      }),
    );
  }

  app.use(express.json({ limit: '100kb' }));
  app.use(notFoundHandler);
  app.use(createErrorHandler(options.logger));

  return app;
}
