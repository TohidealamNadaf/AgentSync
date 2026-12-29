import type { LockConflict, LockErrorCode } from '@agentsync/shared';
import { AppError } from './app-error.js';

export class LockDomainError extends AppError {
  public override readonly code: LockErrorCode;

  constructor(
    code: LockErrorCode,
    message: string,
    statusCode: number,
    details?: unknown,
    cause?: unknown,
  ) {
    super(message, {
      code,
      statusCode,
      details,
      cause,
    });
    this.name = 'LockDomainError';
    this.code = code;
  }
}

export class FileLockedError extends LockDomainError {
  constructor(message = 'One or more requested files are already locked', conflicts?: LockConflict[]) {
    super('FILE_LOCKED', message, 409, conflicts ? { conflicts } : undefined);
    this.name = 'FileLockedError';
  }
}

export class FileReservedError extends LockDomainError {
  constructor(message = 'One or more requested files are reserved by another task', conflicts?: LockConflict[]) {
    super('FILE_RESERVED', message, 409, conflicts ? { conflicts } : undefined);
    this.name = 'FileReservedError';
  }
}

export class InvalidPathError extends LockDomainError {
  constructor(rawPath: string, reason: string) {
    super('INVALID_PATH', `Invalid repository-relative path "${rawPath}": ${reason}`, 400, {
      path: rawPath,
      reason,
    });
    this.name = 'InvalidPathError';
  }
}

export class LockNotFoundError extends LockDomainError {
  constructor(repositoryId: string, filePath: string) {
    super('LOCK_NOT_FOUND', `No active lock found for ${repositoryId}:${filePath}`, 404, {
      repositoryId,
      filePath,
    });
    this.name = 'LockNotFoundError';
  }
}

export class LockOwnershipMismatchError extends LockDomainError {
  constructor(repositoryId: string, filePath: string) {
    super(
      'LOCK_OWNERSHIP_MISMATCH',
      `Ownership token does not match active lock for ${repositoryId}:${filePath}`,
      403,
      { repositoryId, filePath },
    );
    this.name = 'LockOwnershipMismatchError';
  }
}

export class LeaseExpiredError extends LockDomainError {
  constructor(repositoryId: string, filePath: string) {
    super('LEASE_EXPIRED', `Editing lease has expired for ${repositoryId}:${filePath}`, 409, {
      repositoryId,
      filePath,
    });
    this.name = 'LeaseExpiredError';
  }
}

export class StaleFencingTokenError extends LockDomainError {
  constructor(repositoryId: string, filePath: string, providedToken?: number, currentToken?: number) {
    super(
      'STALE_FENCING_TOKEN',
      `Stale fencing token rejected for ${repositoryId}:${filePath}`,
      409,
      {
        repositoryId,
        filePath,
        ...(providedToken !== undefined ? { providedToken } : {}),
        ...(currentToken !== undefined ? { currentToken } : {}),
      },
    );
    this.name = 'StaleFencingTokenError';
  }
}

export class ReservationConflictError extends LockDomainError {
  constructor(
    message = 'One or more requested files have a conflicting task reservation',
    conflicts?: LockConflict[],
  ) {
    super('RESERVATION_CONFLICT', message, 409, conflicts ? { conflicts } : undefined);
    this.name = 'ReservationConflictError';
  }
}

export class RedisUnavailableError extends LockDomainError {
  constructor(message = 'Redis is unavailable; write permissions cannot be granted', cause?: unknown) {
    super('REDIS_UNAVAILABLE', message, 503, undefined, cause);
    this.name = 'RedisUnavailableError';
  }
}
