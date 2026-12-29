import pino, { type Logger } from 'pino';
import type { AppEnv } from '../config/env.js';

export type AppLogger = Logger;

export function createLogger(env: Pick<AppEnv, 'LOG_LEVEL' | 'NODE_ENV'>): AppLogger {
  return pino({
    level: env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL,
    base: {
      service: 'agentsync-server',
      env: env.NODE_ENV,
    },
    redact: {
      paths: [
        'req.headers.authorization',
        'headers.authorization',
        'authorization',
        'token',
        'rawToken',
        'ownerToken',
        'internalOwnerToken',
        '*.authorization',
        '*.token',
        '*.rawToken',
        '*.ownerToken',
        '*.internalOwnerToken',
      ],
      censor: '[REDACTED]',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}
