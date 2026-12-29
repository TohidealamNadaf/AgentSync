import {
  fileLockSchema,
  lockConflictSchema,
  lockRequestSchema,
  taskReservationSchema,
  type FencingToken,
  type FileLock,
  type LockConflict,
  type LockErrorCode,
  type LockRequest,
  type LockResult,
  type PathCasePolicy,
} from '@agentsync/shared';
import type { AppLogger } from '../../infrastructure/logger.js';
import type { RedisService } from '../../infrastructure/redis.js';
import {
  LeaseExpiredError,
  LockNotFoundError,
  LockOwnershipMismatchError,
  RedisUnavailableError,
  StaleFencingTokenError,
} from '../../errors/lock-errors.js';
import { ACQUIRE_LOCKS_LUA, RELEASE_LOCK_LUA, RENEW_LOCK_LUA } from './lua-scripts.js';
import { normalizeRepoRelativePath, normalizeRepoRelativePaths } from './path-normalizer.js';
import {
  createLockKeyBuilder,
  DEFAULT_REDIS_KEY_PREFIX,
  generateOwnerToken,
  hashOwnerToken,
  type LockKeyBuilder,
} from './redis-keys.js';

export interface SingleFileLockRequest extends Omit<LockRequest, 'filePaths'> {
  filePath: string;
}

export interface RenewLockInput {
  repositoryId: string;
  filePath: string;
  ownerToken: string;
  ttlMs?: number;
  expectedFencingToken?: FencingToken;
  casePolicy?: PathCasePolicy;
}

export interface ReleaseLockInput {
  repositoryId: string;
  filePath: string;
  ownerToken: string;
  expectedFencingToken?: FencingToken;
  casePolicy?: PathCasePolicy;
}

export interface CheckOwnershipInput {
  repositoryId: string;
  filePath: string;
  ownerToken: string;
  expectedFencingToken?: FencingToken;
  casePolicy?: PathCasePolicy;
}

export interface OwnershipCheckResult {
  isOwner: boolean;
  lock: FileLock | null;
  reason?: LockErrorCode;
}

export interface GetLockInput {
  repositoryId: string;
  filePath: string;
  casePolicy?: PathCasePolicy;
}

export interface CreateDistributedLockServiceOptions {
  redis: RedisService;
  logger: AppLogger;
  defaultLeaseTtlMs: number;
  keyPrefix?: string;
}

export interface DistributedLockService {
  acquireLock(request: SingleFileLockRequest): Promise<LockResult>;
  acquireLocks(request: LockRequest): Promise<LockResult>;
  renewLock(input: RenewLockInput): Promise<FileLock>;
  releaseLock(input: ReleaseLockInput): Promise<FileLock>;
  checkOwnership(input: CheckOwnershipInput): Promise<OwnershipCheckResult>;
  getLock(input: GetLockInput): Promise<FileLock | null>;
  listActiveLocks(repositoryId?: string): Promise<FileLock[]>;
  detectConflicts(request: LockRequest): Promise<LockConflict[]>;
}

interface AcquireLuaResponse {
  ok: boolean;
  locks?: unknown[];
  conflicts?: unknown[];
  error?: LockErrorCode;
  filePath?: string;
  currentToken?: number;
}

interface SingleLockLuaResponse {
  ok: boolean;
  lock?: unknown;
  error?: LockErrorCode;
  currentToken?: number;
}

function assertRedisAvailable(redis: RedisService): void {
  if (!redis.isReady()) {
    throw new RedisUnavailableError();
  }
}

function wrapRedisError(error: unknown, logger: AppLogger, operation: string): never {
  if (
    error instanceof RedisUnavailableError ||
    error instanceof LockNotFoundError ||
    error instanceof LockOwnershipMismatchError ||
    error instanceof LeaseExpiredError ||
    error instanceof StaleFencingTokenError
  ) {
    throw error;
  }

  logger.error({ err: error, operation }, 'Redis operation failed in distributed lock service');
  throw new RedisUnavailableError(`Redis unavailable during ${operation}`, error);
}

export function createDistributedLockService(
  options: CreateDistributedLockServiceOptions,
): DistributedLockService {
  const { redis, defaultLeaseTtlMs } = options;
  const logger = options.logger.child({ component: 'distributed-lock-service' });
  const keys: LockKeyBuilder = createLockKeyBuilder(options.keyPrefix ?? DEFAULT_REDIS_KEY_PREFIX);

  const acquireLocks = async (rawRequest: LockRequest): Promise<LockResult> => {
    const parsed = lockRequestSchema.parse(rawRequest);
    const normalizedPaths = normalizeRepoRelativePaths(parsed.filePaths, parsed.casePolicy);

    assertRedisAvailable(redis);

    const ttlMs = parsed.ttlMs ?? defaultLeaseTtlMs;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + ttlMs;
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const ownerToken = parsed.ownerToken ?? generateOwnerToken();
    const ownerTokenHash = hashOwnerToken(ownerToken);

    const luaKeys: string[] = [
      keys.fencingSequenceKey(),
      keys.activeLocksIndexKey(),
      keys.repoLocksIndexKey(parsed.repositoryId),
    ];

    const luaArgs: Array<string | number> = [
      nowIso,
      ttlMs,
      expiresAtMs,
      expiresAtIso,
      parsed.repositoryId,
      parsed.agentId,
      parsed.taskId,
      parsed.branch,
      ownerToken,
      ownerTokenHash,
      parsed.casePolicy,
      parsed.expectedFencingToken !== undefined ? String(parsed.expectedFencingToken) : '',
      normalizedPaths.length,
    ];

    for (const filePath of normalizedPaths) {
      luaKeys.push(
        keys.lockKey(parsed.repositoryId, filePath),
        keys.reservationKey(parsed.repositoryId, filePath),
        keys.fileFencingMetaKey(parsed.repositoryId, filePath),
      );
      luaArgs.push(filePath, keys.lockMember(parsed.repositoryId, filePath));
    }

    try {
      const client = redis.getClient();
      const rawResult = await client.eval(ACQUIRE_LOCKS_LUA, luaKeys.length, ...luaKeys, ...luaArgs);
      const result = JSON.parse(String(rawResult)) as AcquireLuaResponse;

      if (!result.ok && result.error === 'STALE_FENCING_TOKEN') {
        logger.warn(
          {
            repositoryId: parsed.repositoryId,
            filePath: result.filePath,
            agentId: parsed.agentId,
            taskId: parsed.taskId,
          },
          'Rejected lock acquisition due to stale fencing token',
        );
        throw new StaleFencingTokenError(
          parsed.repositoryId,
          result.filePath ?? normalizedPaths[0] ?? '',
          parsed.expectedFencingToken,
          result.currentToken,
        );
      }

      if (!result.ok) {
        const conflicts = (result.conflicts ?? []).map((item) => lockConflictSchema.parse(item));
        logger.info(
          {
            repositoryId: parsed.repositoryId,
            agentId: parsed.agentId,
            taskId: parsed.taskId,
            branch: parsed.branch,
            requestedCount: normalizedPaths.length,
            conflictCount: conflicts.length,
          },
          'Lock acquisition blocked by conflicts',
        );
        return {
          acquired: false,
          locks: [],
          conflicts,
        };
      }

      const locks = (result.locks ?? []).map((item) => fileLockSchema.parse(item));
      logger.info(
        {
          repositoryId: parsed.repositoryId,
          agentId: parsed.agentId,
          taskId: parsed.taskId,
          branch: parsed.branch,
          fileCount: locks.length,
          fencingTokens: locks.map((l) => l.fencingToken),
        },
        'Acquired distributed file locks',
      );

      return {
        acquired: true,
        locks,
        conflicts: [],
      };
    } catch (error) {
      wrapRedisError(error, logger, 'acquireLocks');
    }
  };

  const acquireLock = async (request: SingleFileLockRequest): Promise<LockResult> => {
    const { filePath, ...rest } = request;
    return acquireLocks({
      ...rest,
      filePaths: [filePath],
    });
  };

  const renewLock = async (input: RenewLockInput): Promise<FileLock> => {
    const casePolicy = input.casePolicy ?? 'case-sensitive';
    const normalizedPath = normalizeRepoRelativePath(input.filePath, casePolicy);

    assertRedisAvailable(redis);

    const ttlMs = input.ttlMs ?? defaultLeaseTtlMs;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + ttlMs;
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const ownerTokenHash = hashOwnerToken(input.ownerToken);
    const member = keys.lockMember(input.repositoryId, normalizedPath);

    const luaKeys = [
      keys.lockKey(input.repositoryId, normalizedPath),
      keys.activeLocksIndexKey(),
      keys.repoLocksIndexKey(input.repositoryId),
      keys.fileFencingMetaKey(input.repositoryId, normalizedPath),
    ];

    const luaArgs: Array<string | number> = [
      nowIso,
      ttlMs,
      expiresAtMs,
      expiresAtIso,
      input.ownerToken,
      ownerTokenHash,
      input.expectedFencingToken !== undefined ? String(input.expectedFencingToken) : '',
      member,
    ];

    try {
      const client = redis.getClient();
      const rawResult = await client.eval(RENEW_LOCK_LUA, luaKeys.length, ...luaKeys, ...luaArgs);
      const result = JSON.parse(String(rawResult)) as SingleLockLuaResponse;

      if (!result.ok) {
        mapSingleLockLuaError(result, input.repositoryId, normalizedPath, input.expectedFencingToken);
      }

      const updated = fileLockSchema.parse(result.lock);
      logger.debug(
        {
          repositoryId: updated.repositoryId,
          filePath: updated.filePath,
          agentId: updated.agentId,
          taskId: updated.taskId,
          fencingToken: updated.fencingToken,
          expiresAt: updated.expiresAt,
        },
        'Renewed distributed file lock',
      );
      return updated;
    } catch (error) {
      wrapRedisError(error, logger, 'renewLock');
    }
  };

  const releaseLock = async (input: ReleaseLockInput): Promise<FileLock> => {
    const casePolicy = input.casePolicy ?? 'case-sensitive';
    const normalizedPath = normalizeRepoRelativePath(input.filePath, casePolicy);

    assertRedisAvailable(redis);

    const ownerTokenHash = hashOwnerToken(input.ownerToken);
    const member = keys.lockMember(input.repositoryId, normalizedPath);

    const luaKeys = [
      keys.lockKey(input.repositoryId, normalizedPath),
      keys.activeLocksIndexKey(),
      keys.repoLocksIndexKey(input.repositoryId),
      keys.fileFencingMetaKey(input.repositoryId, normalizedPath),
    ];

    const luaArgs = [
      input.ownerToken,
      ownerTokenHash,
      input.expectedFencingToken !== undefined ? String(input.expectedFencingToken) : '',
      member,
    ];

    try {
      const client = redis.getClient();
      const rawResult = await client.eval(RELEASE_LOCK_LUA, luaKeys.length, ...luaKeys, ...luaArgs);
      const result = JSON.parse(String(rawResult)) as SingleLockLuaResponse;

      if (!result.ok) {
        mapSingleLockLuaError(result, input.repositoryId, normalizedPath, input.expectedFencingToken);
      }

      const released = fileLockSchema.parse(result.lock);
      logger.info(
        {
          repositoryId: released.repositoryId,
          filePath: released.filePath,
          agentId: released.agentId,
          taskId: released.taskId,
          fencingToken: released.fencingToken,
        },
        'Released distributed file lock',
      );
      return released;
    } catch (error) {
      wrapRedisError(error, logger, 'releaseLock');
    }
  };

  const getLock = async (input: GetLockInput): Promise<FileLock | null> => {
    const casePolicy = input.casePolicy ?? 'case-sensitive';
    const normalizedPath = normalizeRepoRelativePath(input.filePath, casePolicy);

    assertRedisAvailable(redis);

    try {
      const client = redis.getClient();
      const raw = await client.get(keys.lockKey(input.repositoryId, normalizedPath));
      if (!raw) {
        return null;
      }
      return fileLockSchema.parse(JSON.parse(raw));
    } catch (error) {
      wrapRedisError(error, logger, 'getLock');
    }
  };

  const checkOwnership = async (input: CheckOwnershipInput): Promise<OwnershipCheckResult> => {
    const casePolicy = input.casePolicy ?? 'case-sensitive';
    const normalizedPath = normalizeRepoRelativePath(input.filePath, casePolicy);

    assertRedisAvailable(redis);

    try {
      const client = redis.getClient();
      const [rawLock, rawMeta] = await client.mget(
        keys.lockKey(input.repositoryId, normalizedPath),
        keys.fileFencingMetaKey(input.repositoryId, normalizedPath),
      );

      if (!rawLock) {
        if (rawMeta) {
          const meta = JSON.parse(rawMeta) as {
            lastFencingToken?: number;
            lastOwnerHash?: string;
          };
          if (
            input.expectedFencingToken !== undefined &&
            meta.lastFencingToken !== undefined &&
            input.expectedFencingToken < meta.lastFencingToken
          ) {
            return { isOwner: false, lock: null, reason: 'STALE_FENCING_TOKEN' };
          }
          if (meta.lastOwnerHash === hashOwnerToken(input.ownerToken)) {
            return { isOwner: false, lock: null, reason: 'LEASE_EXPIRED' };
          }
        }
        return { isOwner: false, lock: null, reason: 'LOCK_NOT_FOUND' };
      }

      const lock = fileLockSchema.parse(JSON.parse(rawLock));
      if (lock.ownerToken !== input.ownerToken) {
        if (
          input.expectedFencingToken !== undefined &&
          input.expectedFencingToken < lock.fencingToken
        ) {
          return { isOwner: false, lock, reason: 'STALE_FENCING_TOKEN' };
        }
        return { isOwner: false, lock, reason: 'LOCK_OWNERSHIP_MISMATCH' };
      }

      if (
        input.expectedFencingToken !== undefined &&
        input.expectedFencingToken < lock.fencingToken
      ) {
        return { isOwner: false, lock, reason: 'STALE_FENCING_TOKEN' };
      }

      return { isOwner: true, lock };
    } catch (error) {
      wrapRedisError(error, logger, 'checkOwnership');
    }
  };

  const listActiveLocks = async (repositoryId?: string): Promise<FileLock[]> => {
    assertRedisAvailable(redis);

    const indexKey = repositoryId
      ? keys.repoLocksIndexKey(repositoryId)
      : keys.activeLocksIndexKey();

    try {
      const client = redis.getClient();
      const nowMs = Date.now();

      // Remove index entries whose leases have already expired.
      await client.zremrangebyscore(indexKey, '-inf', nowMs - 1);
      const members = await client.zrange(indexKey, 0, -1);

      if (members.length === 0) {
        return [];
      }

      const lockKeys = members.map((member) => keys.lockKeyFromMember(member));
      const values = await client.mget(...lockKeys);

      const activeLocks: FileLock[] = [];
      const staleMembers: string[] = [];

      values.forEach((raw, idx) => {
        const member = members[idx];
        if (!raw) {
          if (member) {
            staleMembers.push(member);
          }
          return;
        }
        activeLocks.push(fileLockSchema.parse(JSON.parse(raw)));
      });

      if (staleMembers.length > 0) {
        await client.zrem(indexKey, ...staleMembers);
      }

      return activeLocks;
    } catch (error) {
      wrapRedisError(error, logger, 'listActiveLocks');
    }
  };

  const detectConflicts = async (rawRequest: LockRequest): Promise<LockConflict[]> => {
    const parsed = lockRequestSchema.parse(rawRequest);
    const normalizedPaths = normalizeRepoRelativePaths(parsed.filePaths, parsed.casePolicy);

    assertRedisAvailable(redis);

    try {
      const client = redis.getClient();
      const lockKeys = normalizedPaths.map((p) => keys.lockKey(parsed.repositoryId, p));
      const resKeys = normalizedPaths.map((p) => keys.reservationKey(parsed.repositoryId, p));

      const [rawLocks, rawReservations] = await Promise.all([
        client.mget(...lockKeys),
        client.mget(...resKeys),
      ]);

      const conflicts: LockConflict[] = [];

      normalizedPaths.forEach((filePath, idx) => {
        const rawRes = rawReservations[idx];
        if (rawRes) {
          const res = taskReservationSchema.parse(JSON.parse(rawRes));
          if (res.state === 'active' || res.state === 'handover_pending') {
            const isAuthorized =
              res.taskId === parsed.taskId &&
              parsed.ownerToken !== undefined &&
              res.ownerToken === parsed.ownerToken;
            if (!isAuthorized) {
              conflicts.push({
                repositoryId: parsed.repositoryId,
                filePath,
                reason: 'FILE_RESERVED',
                heldBy: {
                  agentId: res.agentId,
                  taskId: res.taskId,
                  branch: res.branch,
                  fencingToken: res.fencingToken,
                },
              });
            }
          }
        }

        const rawLock = rawLocks[idx];
        if (rawLock) {
          const lock = fileLockSchema.parse(JSON.parse(rawLock));
          const isSameOwner =
            parsed.ownerToken !== undefined &&
            lock.ownerToken === parsed.ownerToken &&
            lock.taskId === parsed.taskId &&
            lock.agentId === parsed.agentId;
          if (!isSameOwner) {
            conflicts.push({
              repositoryId: parsed.repositoryId,
              filePath,
              reason: 'FILE_LOCKED',
              heldBy: {
                agentId: lock.agentId,
                taskId: lock.taskId,
                branch: lock.branch,
                fencingToken: lock.fencingToken,
                expiresAt: lock.expiresAt,
              },
            });
          }
        }
      });

      return conflicts;
    } catch (error) {
      wrapRedisError(error, logger, 'detectConflicts');
    }
  };

  return {
    acquireLock,
    acquireLocks,
    renewLock,
    releaseLock,
    checkOwnership,
    getLock,
    listActiveLocks,
    detectConflicts,
  };
}

function mapSingleLockLuaError(
  result: SingleLockLuaResponse,
  repositoryId: string,
  filePath: string,
  providedToken?: number,
): never {
  switch (result.error) {
    case 'STALE_FENCING_TOKEN':
      throw new StaleFencingTokenError(repositoryId, filePath, providedToken, result.currentToken);
    case 'LOCK_OWNERSHIP_MISMATCH':
      throw new LockOwnershipMismatchError(repositoryId, filePath);
    case 'LEASE_EXPIRED':
      throw new LeaseExpiredError(repositoryId, filePath);
    case 'LOCK_NOT_FOUND':
    default:
      throw new LockNotFoundError(repositoryId, filePath);
  }
}
