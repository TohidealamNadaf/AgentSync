import type { RedisHealthCheck } from '@agentsync/shared';
import { Redis } from 'ioredis';
import type { AppLogger } from './logger.js';

export interface RedisService {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  checkHealth(): Promise<RedisHealthCheck>;
  getClient(): Redis;
  isReady(): boolean;
}

export interface CreateRedisServiceOptions {
  url: string;
  connectTimeoutMs: number;
  logger: AppLogger;
}

export function createRedisService(options: CreateRedisServiceOptions): RedisService {
  const { url, connectTimeoutMs, logger } = options;
  const redisLogger = logger.child({ component: 'redis' });

  const client = new Redis(url, {
    lazyConnect: true,
    connectTimeout: connectTimeoutMs,
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    retryStrategy(times: number) {
      return Math.min(times * 500, 5000);
    },
  });

  client.on('connect', () => {
    redisLogger.info('Redis socket connected');
  });

  client.on('ready', () => {
    redisLogger.info('Redis client ready');
  });

  client.on('error', (error: Error) => {
    redisLogger.error({ err: error }, 'Redis connection error');
  });

  client.on('close', () => {
    redisLogger.info('Redis connection closed');
  });

  return {
    getClient(): Redis {
      return client;
    },

    isReady(): boolean {
      return client.status === 'ready';
    },

    async connect(): Promise<void> {
      await client.connect();
    },

    async disconnect(): Promise<void> {
      if (client.status === 'end') {
        return;
      }

      try {
        if (client.status === 'ready' || client.status === 'connect') {
          await client.quit();
        } else {
          client.disconnect(false);
        }
      } catch (error) {
        redisLogger.warn({ err: error }, 'Forced Redis disconnect during shutdown');
        client.disconnect(false);
      }
    },

    async checkHealth(): Promise<RedisHealthCheck> {
      if (client.status !== 'ready') {
        return {
          status: 'down',
          latencyMs: null,
          error: `Redis client is not ready (status: ${client.status})`,
        };
      }

      const start = performance.now();
      try {
        const pong = await client.ping();
        const latencyMs = Math.round((performance.now() - start) * 100) / 100;

        if (pong !== 'PONG') {
          return {
            status: 'down',
            latencyMs,
            error: `Unexpected Redis PING response: ${pong}`,
          };
        }

        return {
          status: 'up',
          latencyMs,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown Redis error';
        return {
          status: 'down',
          latencyMs: null,
          error: message,
        };
      }
    },
  };
}
