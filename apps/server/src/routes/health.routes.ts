import type { HealthResponse } from '@agentsync/shared';
import { Router } from 'express';
import type { RedisService } from '../infrastructure/redis.js';

export interface CreateHealthRouterOptions {
  redis: Pick<RedisService, 'checkHealth'>;
}

export function createHealthRouter(options: CreateHealthRouterOptions): Router {
  const router = Router();

  router.get('/health', async (_req, res) => {
    const redisHealth = await options.redis.checkHealth();
    const isHealthy = redisHealth.status === 'up';

    const response: HealthResponse = {
      status: isHealthy ? 'ok' : 'degraded',
      service: 'agentsync-server',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      checks: {
        server: { status: 'up' },
        redis: redisHealth,
      },
    };

    res.status(isHealthy ? 200 : 503).json(response);
  });

  return router;
}
