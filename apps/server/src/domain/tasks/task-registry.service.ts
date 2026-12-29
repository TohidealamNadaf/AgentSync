import crypto from 'node:crypto';
import {
  taskRecordSchema,
  type PathCasePolicy,
  type TaskRecord,
  type TaskStatus,
} from '@agentsync/shared';
import { NotFoundError } from '../../errors/app-error.js';
import { ForbiddenError } from '../../errors/auth-errors.js';
import { RedisUnavailableError } from '../../errors/lock-errors.js';
import type { AppLogger } from '../../infrastructure/logger.js';
import type { RedisService } from '../../infrastructure/redis.js';
import { normalizeRepoRelativePaths } from '../locking/path-normalizer.js';
import {
  DEFAULT_REDIS_KEY_PREFIX,
  encodeRepositoryId,
  generateOwnerToken,
} from '../locking/redis-keys.js';

export interface StoredTaskRecord extends TaskRecord {
  /** Server-internal ownership secret for Phase 2 lock/reservation operations; never exposed. */
  internalOwnerToken: string;
}

export interface BeginTaskInput {
  agentId: string;
  developerId: string;
  repositoryId: string;
  branch: string;
  baseCommitSha: string;
  title: string;
  description: string;
  plannedFiles: string[];
  casePolicy?: PathCasePolicy;
}

export interface UpdateTaskStatusInput {
  taskId: string;
  agentId: string;
  developerId: string;
  status: Exclude<TaskStatus, 'cancelled'>;
  description?: string;
  plannedFiles?: string[];
  casePolicy?: PathCasePolicy;
}

export interface TaskOwnershipInput {
  taskId: string;
  agentId: string;
  developerId: string;
}

export interface ListTasksOptions {
  repositoryId?: string;
  activeOnly?: boolean;
}

export interface CreateTaskRegistryOptions {
  redis: RedisService;
  logger: AppLogger;
  keyPrefix?: string;
}

export interface TaskRegistryService {
  beginTask(input: BeginTaskInput): Promise<TaskRecord>;
  getTask(taskId: string): Promise<TaskRecord | null>;
  assertTaskOwnedBy(input: TaskOwnershipInput): Promise<StoredTaskRecord>;
  listTasks(options?: ListTasksOptions): Promise<TaskRecord[]>;
  updateTaskStatus(input: UpdateTaskStatusInput): Promise<TaskRecord>;
  completeTask(input: TaskOwnershipInput & { description?: string }): Promise<TaskRecord>;
  cancelTask(input: TaskOwnershipInput): Promise<{ task: TaskRecord; internalOwnerToken: string }>;
}

function toPublicTask(stored: StoredTaskRecord): TaskRecord {
  return taskRecordSchema.parse({
    taskId: stored.taskId,
    agentId: stored.agentId,
    developerId: stored.developerId,
    repositoryId: stored.repositoryId,
    branch: stored.branch,
    baseCommitSha: stored.baseCommitSha,
    title: stored.title,
    description: stored.description,
    plannedFiles: stored.plannedFiles,
    status: stored.status,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  });
}

export function createTaskRegistryService(
  options: CreateTaskRegistryOptions,
): TaskRegistryService {
  const { redis } = options;
  const prefix = (options.keyPrefix ?? DEFAULT_REDIS_KEY_PREFIX).replace(/:+$/, '');
  const logger = options.logger.child({ component: 'task-registry' });

  const taskKey = (taskId: string) => `${prefix}:task:${taskId}`;
  const allTasksKey = () => `${prefix}:tasks:index`;
  const repoTasksKey = (repositoryId: string) =>
    `${prefix}:tasks:repo:${encodeRepositoryId(repositoryId)}`;

  const assertRedisReady = (): void => {
    if (!redis.isReady()) {
      throw new RedisUnavailableError('Redis unavailable in task registry');
    }
  };

  const getStoredTask = async (taskId: string): Promise<StoredTaskRecord | null> => {
    assertRedisReady();
    try {
      const raw = await redis.getClient().get(taskKey(taskId));
      if (!raw) return null;
      const parsed = JSON.parse(raw) as StoredTaskRecord;
      taskRecordSchema.parse(parsed);
      return parsed;
    } catch (error) {
      if (error instanceof RedisUnavailableError) throw error;
      logger.error({ err: error, taskId }, 'Failed to read task from Redis');
      throw new RedisUnavailableError('Redis unavailable while reading task', error);
    }
  };

  const beginTask = async (input: BeginTaskInput): Promise<TaskRecord> => {
    assertRedisReady();

    const normalizedPlannedFiles =
      input.plannedFiles.length > 0
        ? normalizeRepoRelativePaths(input.plannedFiles, input.casePolicy ?? 'case-sensitive')
        : [];

    const nowIso = new Date().toISOString();
    const stored: StoredTaskRecord = {
      taskId: `task_${crypto.randomUUID()}`,
      agentId: input.agentId.trim(),
      developerId: input.developerId.trim(),
      repositoryId: input.repositoryId.trim(),
      branch: input.branch.trim(),
      baseCommitSha: input.baseCommitSha.trim(),
      title: input.title.trim(),
      description: input.description,
      plannedFiles: normalizedPlannedFiles,
      status: 'in_progress',
      createdAt: nowIso,
      updatedAt: nowIso,
      internalOwnerToken: generateOwnerToken(),
    };

    try {
      const client = redis.getClient();
      const pipeline = client.multi();
      pipeline.set(taskKey(stored.taskId), JSON.stringify(stored));
      pipeline.sadd(allTasksKey(), stored.taskId);
      pipeline.sadd(repoTasksKey(stored.repositoryId), stored.taskId);
      await pipeline.exec();

      logger.info(
        {
          taskId: stored.taskId,
          agentId: stored.agentId,
          developerId: stored.developerId,
          repositoryId: stored.repositoryId,
          branch: stored.branch,
          plannedFileCount: stored.plannedFiles.length,
        },
        'Created task record',
      );

      return toPublicTask(stored);
    } catch (error) {
      logger.error({ err: error }, 'Failed to persist task in Redis');
      throw new RedisUnavailableError('Redis unavailable while creating task', error);
    }
  };

  const getTask = async (taskId: string): Promise<TaskRecord | null> => {
    const stored = await getStoredTask(taskId);
    return stored ? toPublicTask(stored) : null;
  };

  const assertTaskOwnedBy = async (input: TaskOwnershipInput): Promise<StoredTaskRecord> => {
    const stored = await getStoredTask(input.taskId);
    if (!stored) {
      throw new NotFoundError(`Task "${input.taskId}" not found`);
    }
    if (stored.developerId !== input.developerId || stored.agentId !== input.agentId) {
      throw new ForbiddenError(
        'TASK_OWNERSHIP_MISMATCH',
        `Task "${input.taskId}" is not owned by agent "${input.agentId}" under developer "${input.developerId}"`,
      );
    }
    return stored;
  };

  const listTasks = async (listOptions: ListTasksOptions = {}): Promise<TaskRecord[]> => {
    assertRedisReady();

    const indexKey = listOptions.repositoryId
      ? repoTasksKey(listOptions.repositoryId)
      : allTasksKey();

    try {
      const client = redis.getClient();
      const ids = await client.smembers(indexKey);
      if (ids.length === 0) {
        return [];
      }

      const rawValues = await client.mget(...ids.map((id) => taskKey(id)));
      const tasks: TaskRecord[] = [];

      for (const raw of rawValues) {
        if (!raw) continue;
        const publicTask = toPublicTask(JSON.parse(raw) as StoredTaskRecord);
        if (listOptions.activeOnly && publicTask.status === 'cancelled') {
          continue;
        }
        tasks.push(publicTask);
      }

      return tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    } catch (error) {
      logger.error({ err: error }, 'Failed to list tasks from Redis');
      throw new RedisUnavailableError('Redis unavailable while listing tasks', error);
    }
  };

  const updateTaskStatus = async (input: UpdateTaskStatusInput): Promise<TaskRecord> => {
    const stored = await assertTaskOwnedBy(input);
    if (stored.status === 'cancelled') {
      throw new ForbiddenError('TASK_CANCELLED', `Cannot update cancelled task "${stored.taskId}"`);
    }

    const plannedFiles =
      input.plannedFiles !== undefined
        ? input.plannedFiles.length > 0
          ? normalizeRepoRelativePaths(input.plannedFiles, input.casePolicy ?? 'case-sensitive')
          : []
        : stored.plannedFiles;

    const updated: StoredTaskRecord = {
      ...stored,
      status: input.status,
      description: input.description ?? stored.description,
      plannedFiles,
      updatedAt: new Date().toISOString(),
    };

    try {
      await redis.getClient().set(taskKey(updated.taskId), JSON.stringify(updated));
      logger.info(
        {
          taskId: updated.taskId,
          agentId: updated.agentId,
          status: updated.status,
        },
        'Updated task status',
      );
      return toPublicTask(updated);
    } catch (error) {
      logger.error({ err: error, taskId: updated.taskId }, 'Failed to update task in Redis');
      throw new RedisUnavailableError('Redis unavailable while updating task', error);
    }
  };

  const completeTask = async (
    input: TaskOwnershipInput & { description?: string },
  ): Promise<TaskRecord> => {
    // Marks the task ready_for_review WITHOUT releasing persistent reservations or marking integrated.
    return updateTaskStatus({
      taskId: input.taskId,
      agentId: input.agentId,
      developerId: input.developerId,
      status: 'ready_for_review',
      description: input.description,
    });
  };

  const cancelTask = async (
    input: TaskOwnershipInput,
  ): Promise<{ task: TaskRecord; internalOwnerToken: string }> => {
    const stored = await assertTaskOwnedBy(input);
    const updated: StoredTaskRecord = {
      ...stored,
      status: 'cancelled',
      updatedAt: new Date().toISOString(),
    };

    try {
      await redis.getClient().set(taskKey(updated.taskId), JSON.stringify(updated));
      logger.info(
        {
          taskId: updated.taskId,
          agentId: updated.agentId,
          developerId: updated.developerId,
        },
        'Cancelled task',
      );
      return {
        task: toPublicTask(updated),
        internalOwnerToken: stored.internalOwnerToken,
      };
    } catch (error) {
      logger.error({ err: error, taskId: updated.taskId }, 'Failed to cancel task in Redis');
      throw new RedisUnavailableError('Redis unavailable while cancelling task', error);
    }
  };

  return {
    beginTask,
    getTask,
    assertTaskOwnedBy,
    listTasks,
    updateTaskStatus,
    completeTask,
    cancelTask,
  };
}
