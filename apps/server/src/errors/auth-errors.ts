import { AppError } from './app-error.js';

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required') {
    super(message, {
      statusCode: 401,
      code: 'UNAUTHORIZED',
    });
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends AppError {
  constructor(code: string, message: string, details?: unknown) {
    super(message, {
      statusCode: 403,
      code,
      details,
    });
    this.name = 'ForbiddenError';
  }
}

export class RateLimitExceededError extends AppError {
  constructor(retryAfterSeconds: number) {
    super('Rate limit exceeded. Please retry later.', {
      statusCode: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      details: { retryAfterSeconds },
    });
    this.name = 'RateLimitExceededError';
  }
}
