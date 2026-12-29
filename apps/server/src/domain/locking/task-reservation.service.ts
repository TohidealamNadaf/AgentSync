import {
  lockConflictSchema,
  reservationRequestSchema,
  taskReservationSchema,
  type FencingToken,
  type LockConflict,
  type LockErrorCode,
  type PathCasePolicy,
  type ReservationRequest,
  type TaskReservation,
} from '@agentsync/shared';
import type { AppLogger } from '../../infrastructure/logger.js';
import type { RedisService } from '../../infrastructure/redis.js';
import {
  FileLockedError,
  LockNotFoundError,
  LockOwnershipMismatchError,
  RedisUnavailableError,
  StaleFencingTokenError,
} from '../../errors/lock-errors.js';
import { ACQUIRE_RESERVATIONS_LUA, TRANSITION_RESERVATION_LUA } from './lua-scripts.js';
import { normalizeRepoRelativePath, normalizeRepoRelativePaths } from './path-normalizer.js';
import {
  createLockKeyBuilder,
  DEFAULT_REDIS_KEY_PREFIX,
  generateOwnerToken,
  generateReservationId,
  hashOwnerToken,
  type LockKeyBuilder,
} from './redis-keys.js';

export interface SingleFileReservationRequest extends Omit<ReservationRequest, 'filePaths'> {
  filePath: string;
}

export type ReservationResult =
  | {
      reserved: true;
      reservations: TaskReservation[];
      conflicts: [];
    }
  | {
      reserved: false;
      reservations: [];
      conflicts: LockConflict[];
    };

export interface ReservationTransitionInput {
  repositoryId: string;
  filePath: string;
  ownerToken: string;
  expectedFencingToken?: FencingToken;
  casePolicy?: PathCasePolicy;
}

export interface HandoverReservationInput extends ReservationTransitionInput {
  newOwner: {
    agentId: string;
    taskId: string;
    branch: string;
    ownerToken?: string;
  };
}

export interface GetReservationInput {
  repositoryId: string;
  filePath: string;
  casePolicy?: PathCasePolicy;
}

export interface CheckReservationOwnershipInput {
  repositoryId: string;
  filePath: string;
  taskId: string;
  ownerToken: string;
  casePolicy?: PathCasePolicy;
}

export interface CreateTaskReservationServiceOptions {
  redis: RedisService;
  logger: AppLogger;
  keyPrefix?: string;
}

export interface TaskReservationService {
  reserveFile(request: SingleFileReservationRequest): Promise<ReservationResult>;
  reserveFiles(request: ReservationRequest): Promise<ReservationResult>;
  getReservation(input: GetReservationInput): Promise<TaskReservation | null>;
  listActiveReservations(repositoryId?: string): Promise<TaskReservation[]>;
  checkOwnership(
    input: CheckReservationOwnershipInput,
  ): Promise<{ isOwner: boolean; reservation: TaskReservation | null }>;
  releaseReservation(input: ReservationTransitionInput): Promise<TaskReservation>;
  cancelReservation(input: ReservationTransitionInput): Promise<TaskReservation>;
  markIntegrated(input: ReservationTransitionInput): Promise<TaskReservation>;
  handoverReservation(input: HandoverReservationInput): Promise<TaskReservation>;
}

interface AcquireReservationsLuaResponse {
  ok: boolean;
  reservations?: unknown[];
  conflicts?: unknown[];
}

interface TransitionReservationLuaResponse {
  ok: boolean;
  reservation?: unknown;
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
    error instanceof StaleFencingTokenError ||
    error instanceof FileLockedError
  ) {
    throw error;
  }

  logger.error({ err: error, operation }, 'Redis operation failed in task reservation service');
  throw new RedisUnavailableError(`Redis unavailable during ${operation}`, error);
}

export function createTaskReservationService(
  options: CreateTaskReservationServiceOptions,
): TaskReservationService {
  const { redis } = options;
  const logger = options.logger.child({ component: 'task-reservation-service' });
  const keys: LockKeyBuilder = createLockKeyBuilder(options.keyPrefix ?? DEFAULT_REDIS_KEY_PREFIX);

  const reserveFiles = async (rawRequest: ReservationRequest): Promise<ReservationResult> => {
    const parsed = reservationRequestSchema.parse(rawRequest);
    const normalizedPaths = normalizeRepoRelativePaths(parsed.filePaths, parsed.casePolicy);

    assertRedisAvailable(redis);

    const nowIso = new Date().toISOString();
    const ownerToken = parsed.ownerToken ?? generateOwnerToken();
    const ownerTokenHash = hashOwnerToken(ownerToken);

    const luaKeys: string[] = [
      keys.fencingSequenceKey(),
      keys.activeReservationsIndexKey(),
      keys.repoReservationsIndexKey(parsed.repositoryId),
    ];

    const luaArgs: Array<string | number> = [
      nowIso,
      parsed.repositoryId,
      parsed.agentId,
      parsed.taskId,
      parsed.branch,
      ownerToken,
      ownerTokenHash,
      parsed.casePolicy,
      normalizedPaths.length,
    ];

    for (const filePath of normalizedPaths) {
      luaKeys.push(
        keys.reservationKey(parsed.repositoryId, filePath),
        keys.lockKey(parsed.repositoryId, filePath),
        keys.fileFencingMetaKey(parsed.repositoryId, filePath),
      );
      luaArgs.push(
        filePath,
        keys.lockMember(parsed.repositoryId, filePath),
        generateReservationId(),
      );
    }

    try {
      const client = redis.getClient();
      const rawResult = await client.eval(
        ACQUIRE_RESERVATIONS_LUA,
        luaKeys.length,
        ...luaKeys,
        ...luaArgs,
      );
      const result = JSON.parse(String(rawResult)) as AcquireReservationsLuaResponse;

      if (!result.ok) {
        const conflicts = (result.conflicts ?? []).map((item) => lockConflictSchema.parse(item));
        logger.info(
          {
            repositoryId: parsed.repositoryId,
            agentId: parsed.agentId,
            taskId: parsed.taskId,
            branch: parsed.branch,
            conflictCount: conflicts.length,
          },
          'Task reservation blocked by conflicts',
        );
        return {
          reserved: false,
          reservations: [],
          conflicts,
        };
      }

      const reservations = (result.reservations ?? []).map((item) =>
        taskReservationSchema.parse(item),
      );
      logger.info(
        {
          repositoryId: parsed.repositoryId,
          agentId: parsed.agentId,
          taskId: parsed.taskId,
          branch: parsed.branch,
          fileCount: reservations.length,
          fencingTokens: reservations.map((r) => r.fencingToken),
        },
        'Persisted task reservations',
      );
      return {
        reserved: true,
        reservations,
        conflicts: [],
      };
    } catch (error) {
      wrapRedisError(error, logger, 'reserveFiles');
    }
  };

  const reserveFile = async (
    request: SingleFileReservationRequest,
  ): Promise<ReservationResult> => {
    const { filePath, ...rest } = request;
    return reserveFiles({
      ...rest,
      filePaths: [filePath],
    });
  };

  const getReservation = async (input: GetReservationInput): Promise<TaskReservation | null> => {
    const casePolicy = input.casePolicy ?? 'case-sensitive';
    const normalizedPath = normalizeRepoRelativePath(input.filePath, casePolicy);

    assertRedisAvailable(redis);

    try {
      const client = redis.getClient();
      const raw = await client.get(keys.reservationKey(input.repositoryId, normalizedPath));
      if (!raw) {
        return null;
      }
      return taskReservationSchema.parse(JSON.parse(raw));
    } catch (error) {
      wrapRedisError(error, logger, 'getReservation');
    }
  };

  const listActiveReservations = async (repositoryId?: string): Promise<TaskReservation[]> => {
    assertRedisAvailable(redis);

    const indexKey = repositoryId
      ? keys.repoReservationsIndexKey(repositoryId)
      : keys.activeReservationsIndexKey();

    try {
      const client = redis.getClient();
      const members = await client.smembers(indexKey);
      if (members.length === 0) {
        return [];
      }

      const reservationKeys = members.map((member) => keys.reservationKeyFromMember(member));
      const values = await client.mget(...reservationKeys);

      const reservations: TaskReservation[] = [];
      const staleMembers: string[] = [];

      values.forEach((raw, idx) => {
        const member = members[idx];
        if (!raw) {
          if (member) {
            staleMembers.push(member);
          }
          return;
        }
        reservations.push(taskReservationSchema.parse(JSON.parse(raw)));
      });

      if (staleMembers.length > 0) {
        await client.srem(indexKey, ...staleMembers);
      }

      return reservations;
    } catch (error) {
      wrapRedisError(error, logger, 'listActiveReservations');
    }
  };

  const checkOwnership = async (
    input: CheckReservationOwnershipInput,
  ): Promise<{ isOwner: boolean; reservation: TaskReservation | null }> => {
    const reservation = await getReservation({
      repositoryId: input.repositoryId,
      filePath: input.filePath,
      casePolicy: input.casePolicy,
    });

    if (!reservation) {
      return { isOwner: false, reservation: null };
    }

    const isOwner =
      (reservation.state === 'active' || reservation.state === 'handover_pending') &&
      reservation.taskId === input.taskId &&
      reservation.ownerToken === input.ownerToken;

    return { isOwner, reservation };
  };

  const transition = async (
    action: 'released' | 'cancelled' | 'integrated' | 'handover',
    input: ReservationTransitionInput,
    newOwner?: HandoverReservationInput['newOwner'],
  ): Promise<TaskReservation> => {
    const casePolicy = input.casePolicy ?? 'case-sensitive';
    const normalizedPath = normalizeRepoRelativePath(input.filePath, casePolicy);

    assertRedisAvailable(redis);

    const nowIso = new Date().toISOString();
    const member = keys.lockMember(input.repositoryId, normalizedPath);
    const nextOwnerToken = newOwner ? (newOwner.ownerToken ?? generateOwnerToken()) : '';
    const nextOwnerTokenHash = nextOwnerToken ? hashOwnerToken(nextOwnerToken) : '';

    const luaKeys = [
      keys.reservationKey(input.repositoryId, normalizedPath),
      keys.activeReservationsIndexKey(),
      keys.repoReservationsIndexKey(input.repositoryId),
      keys.lockKey(input.repositoryId, normalizedPath),
      keys.activeLocksIndexKey(),
      keys.repoLocksIndexKey(input.repositoryId),
      keys.fencingSequenceKey(),
      keys.fileFencingMetaKey(input.repositoryId, normalizedPath),
    ];

    const luaArgs = [
      action,
      nowIso,
      input.ownerToken,
      input.expectedFencingToken !== undefined ? String(input.expectedFencingToken) : '',
      member,
      newOwner?.agentId ?? '',
      newOwner?.taskId ?? '',
      newOwner?.branch ?? '',
      nextOwnerToken,
      nextOwnerTokenHash,
    ];

    try {
      const client = redis.getClient();
      const rawResult = await client.eval(
        TRANSITION_RESERVATION_LUA,
        luaKeys.length,
        ...luaKeys,
        ...luaArgs,
      );
      const result = JSON.parse(String(rawResult)) as TransitionReservationLuaResponse;

      if (!result.ok) {
        switch (result.error) {
          case 'STALE_FENCING_TOKEN':
            throw new StaleFencingTokenError(
              input.repositoryId,
              normalizedPath,
              input.expectedFencingToken,
              result.currentToken,
            );
          case 'LOCK_OWNERSHIP_MISMATCH':
            throw new LockOwnershipMismatchError(input.repositoryId, normalizedPath);
          case 'FILE_LOCKED':
            throw new FileLockedError(
              `Cannot hand over reservation while another owner holds an active editing lease on ${normalizedPath}`,
            );
          case 'LOCK_NOT_FOUND':
          default:
            throw new LockNotFoundError(input.repositoryId, normalizedPath);
        }
      }

      const transitioned = taskReservationSchema.parse(result.reservation);
      logger.info(
        {
          action,
          repositoryId: transitioned.repositoryId,
          filePath: transitioned.filePath,
          agentId: transitioned.agentId,
          taskId: transitioned.taskId,
          state: transitioned.state,
          fencingToken: transitioned.fencingToken,
        },
        'Transitioned task reservation state',
      );
      return transitioned;
    } catch (error) {
      wrapRedisError(error, logger, `transitionReservation:${action}`);
    }
  };

  return {
    reserveFile,
    reserveFiles,
    getReservation,
    listActiveReservations,
    checkOwnership,
    releaseReservation: (input) => transition('released', input),
    cancelReservation: (input) => transition('cancelled', input),
    markIntegrated: (input) => transition('integrated', input),
    handoverReservation: (input) => transition('handover', input, input.newOwner),
  };
}
