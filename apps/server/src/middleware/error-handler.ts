import type { ErrorResponse } from '@agentsync/shared';
import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../errors/app-error.js';
import type { AppLogger } from '../infrastructure/logger.js';

export function createErrorHandler(logger: AppLogger): ErrorRequestHandler {
  return (err, req, res, _next) => {
    if (err instanceof AppError) {
      const payload: ErrorResponse = {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      };

      if (err.statusCode >= 500) {
        logger.error({ err, path: req.originalUrl }, 'Operational server error');
      } else {
        logger.warn({ code: err.code, statusCode: err.statusCode, path: req.originalUrl }, err.message);
      }

      res.status(err.statusCode).json(payload);
      return;
    }

    if (err instanceof ZodError) {
      const payload: ErrorResponse = {
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: err.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
      };

      logger.warn({ issues: err.issues, path: req.originalUrl }, 'Validation error');
      res.status(400).json(payload);
      return;
    }

    logger.error({ err, path: req.originalUrl }, 'Unhandled error');

    const payload: ErrorResponse = {
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected internal error occurred',
      },
    };

    res.status(500).json(payload);
  };
}
