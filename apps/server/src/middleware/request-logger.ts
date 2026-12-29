import type { RequestHandler } from 'express';
import type { AppLogger } from '../infrastructure/logger.js';

export function createRequestLogger(logger: AppLogger): RequestHandler {
  return (req, res, next) => {
    const start = performance.now();

    res.on('finish', () => {
      const durationMs = Math.round((performance.now() - start) * 100) / 100;
      const logPayload = {
        method: req.method,
        path: req.originalUrl,
        statusCode: res.statusCode,
        durationMs,
      };

      if (res.statusCode >= 500) {
        logger.error(logPayload, 'HTTP request failed');
      } else if (res.statusCode >= 400) {
        logger.warn(logPayload, 'HTTP request returned client error');
      } else {
        logger.info(logPayload, 'HTTP request completed');
      }
    });

    next();
  };
}
