import crypto from 'node:crypto';
import { agentSessionSchema, type AgentSession, type AgentStatus } from '@agentsync/shared';
import { NotFoundError } from '../../errors/app-error.js';
import { ForbiddenError } from '../../errors/auth-errors.js';
import { RedisUnavailableError } from '../../errors/lock-errors.js';
import type { AppLogger } from '../../infrastructure/logger.js';
import type { RedisService } from '../../infrastructure/redis.js';
import { DEFAULT_REDIS_KEY_PREFIX, encodeRepositoryId } from '../locking/redis-keys.js';

export interface RegisterAgentInput {
  agentId?: string;
  developerId: string;
  deviceId: string;
  repositoryId: string;
  branch: string;
  headCommitSha: string;
}

export interface HeartbeatInput {
  agentId: string;
  developerId: string;
  branch?: string;
  headCommitSha?: string;
  currentTaskId?: string | null;
  status?: Exclude<AgentStatus, 'offline'>;
}

export interface ListAgentsOptions {
  repositoryId?: string;
  includeOffline?: boolean;
}

export interface CreateAgentRegistryOptions {
  redis: RedisService;
  logger: AppLogger;
  heartbeatTimeoutMs: number;
  keyPrefix?: string;
}

export interface AgentRegistryService {
  registerAgent(input: RegisterAgentInput): Promise<AgentSession>;
  getAgent(agentId: string): Promise<AgentSession | null>;
  assertAgentOwnedBy(agentId: string, developerId: string): Promise<AgentSession>;
  listAgents(options?: ListAgentsOptions): Promise<AgentSession[]>;
  heartbeat(input: HeartbeatInput): Promise<AgentSession>;
  setCurrentTask(agentId: string, developerId: string, taskId: string | null): Promise<AgentSession>;
}

export function createAgentRegistryService(
  options: CreateAgentRegistryOptions,
): AgentRegistryService {
  const { redis, heartbeatTimeoutMs } = options;
  const prefix = (options.keyPrefix ?? DEFAULT_REDIS_KEY_PREFIX).replace(/:+$/, '');
  const logger = options.logger.child({ component: 'agent-registry' });

  const agentKey = (agentId: string) => `${prefix}:agent:${agentId}`;
  const allAgentsKey = () => `${prefix}:agents:index`;
  const repoAgentsKey = (repositoryId: string) =>
    `${prefix}:agents:repo:${encodeRepositoryId(repositoryId)}`;
  const devAgentsKey = (developerId: string) =>
    `${prefix}:agents:dev:${encodeURIComponent(developerId)}`;

  const assertRedisReady = (): void => {
    if (!redis.isReady()) {
      throw new RedisUnavailableError('Redis unavailable in agent registry');
    }
  };

  const withComputedPresence = (session: AgentSession): AgentSession => {
    const lastSeenMs = Date.parse(session.lastHeartbeatAt);
    const isOffline = Number.isNaN(lastSeenMs) || Date.now() - lastSeenMs > heartbeatTimeoutMs;
    if (isOffline && session.status !== 'offline') {
      return { ...session, status: 'offline' };
    }
    return session;
  };

  const getRawAgent = async (agentId: string): Promise<AgentSession | null> => {
    assertRedisReady();
    try {
      const raw = await redis.getClient().get(agentKey(agentId));
      if (!raw) return null;
      return agentSessionSchema.parse(JSON.parse(raw));
    } catch (error) {
      if (error instanceof RedisUnavailableError) throw error;
      logger.error({ err: error, agentId }, 'Failed to read agent from Redis');
      throw new RedisUnavailableError('Redis unavailable while reading agent', error);
    }
  };

  const registerAgent = async (input: RegisterAgentInput): Promise<AgentSession> => {
    assertRedisReady();

    const nowIso = new Date().toISOString();
    const agentId = input.agentId?.trim() || `agent_${crypto.randomUUID()}`;

    const existing = await getRawAgent(agentId);
    if (existing && existing.developerId !== input.developerId) {
      throw new ForbiddenError(
        'AGENT_OWNERSHIP_MISMATCH',
        `Agent "${agentId}" is bound to a different developer`,
      );
    }

    const session: AgentSession = agentSessionSchema.parse({
      agentId,
      developerId: input.developerId,
      deviceId: input.deviceId.trim(),
      repositoryId: input.repositoryId.trim(),
      branch: input.branch.trim(),
      headCommitSha: input.headCommitSha.trim(),
      currentTaskId: existing?.currentTaskId ?? null,
      status: 'online',
      registeredAt: existing?.registeredAt ?? nowIso,
      lastHeartbeatAt: nowIso,
    });

    try {
      const client = redis.getClient();
      const pipeline = client.multi();
      pipeline.set(agentKey(agentId), JSON.stringify(session));
      pipeline.sadd(allAgentsKey(), agentId);
      pipeline.sadd(repoAgentsKey(session.repositoryId), agentId);
      pipeline.sadd(devAgentsKey(session.developerId), agentId);
      if (existing && existing.repositoryId !== session.repositoryId) {
        pipeline.srem(repoAgentsKey(existing.repositoryId), agentId);
      }
      await pipeline.exec();

      logger.info(
        {
          agentId: session.agentId,
          developerId: session.developerId,
          repositoryId: session.repositoryId,
          branch: session.branch,
        },
        'Registered agent session',
      );

      return session;
    } catch (error) {
      logger.error({ err: error, agentId }, 'Failed to register agent in Redis');
      throw new RedisUnavailableError('Redis unavailable while registering agent', error);
    }
  };

  const getAgent = async (agentId: string): Promise<AgentSession | null> => {
    const raw = await getRawAgent(agentId);
    return raw ? withComputedPresence(raw) : null;
  };

  const assertAgentOwnedBy = async (
    agentId: string,
    developerId: string,
  ): Promise<AgentSession> => {
    const agent = await getAgent(agentId);
    if (!agent) {
      throw new NotFoundError(`Agent session "${agentId}" not found`);
    }
    if (agent.developerId !== developerId) {
      throw new ForbiddenError(
        'AGENT_OWNERSHIP_MISMATCH',
        `Authenticated developer "${developerId}" does not own agent "${agentId}"`,
      );
    }
    return agent;
  };

  const listAgents = async (listOptions: ListAgentsOptions = {}): Promise<AgentSession[]> => {
    assertRedisReady();

    const indexKey = listOptions.repositoryId
      ? repoAgentsKey(listOptions.repositoryId)
      : allAgentsKey();

    try {
      const client = redis.getClient();
      const ids = await client.smembers(indexKey);
      if (ids.length === 0) {
        return [];
      }

      const rawValues = await client.mget(...ids.map((id) => agentKey(id)));
      const agents: AgentSession[] = [];

      for (const raw of rawValues) {
        if (!raw) continue;
        const computed = withComputedPresence(agentSessionSchema.parse(JSON.parse(raw)));
        if (!listOptions.includeOffline && computed.status === 'offline') {
          continue;
        }
        agents.push(computed);
      }

      return agents.sort((a, b) => b.lastHeartbeatAt.localeCompare(a.lastHeartbeatAt));
    } catch (error) {
      logger.error({ err: error }, 'Failed to list agents from Redis');
      throw new RedisUnavailableError('Redis unavailable while listing agents', error);
    }
  };

  const heartbeat = async (input: HeartbeatInput): Promise<AgentSession> => {
    const existing = await assertAgentOwnedBy(input.agentId, input.developerId);
    const nowIso = new Date().toISOString();

    const updated: AgentSession = agentSessionSchema.parse({
      ...existing,
      branch: input.branch?.trim() ?? existing.branch,
      headCommitSha: input.headCommitSha?.trim() ?? existing.headCommitSha,
      currentTaskId:
        input.currentTaskId !== undefined ? input.currentTaskId : existing.currentTaskId,
      status: input.status ?? 'online',
      lastHeartbeatAt: nowIso,
    });

    try {
      await redis.getClient().set(agentKey(updated.agentId), JSON.stringify(updated));
      return updated;
    } catch (error) {
      logger.error({ err: error, agentId: updated.agentId }, 'Failed to update heartbeat in Redis');
      throw new RedisUnavailableError('Redis unavailable while updating heartbeat', error);
    }
  };

  const setCurrentTask = async (
    agentId: string,
    developerId: string,
    taskId: string | null,
  ): Promise<AgentSession> => {
    return heartbeat({
      agentId,
      developerId,
      currentTaskId: taskId,
      status: taskId ? 'online' : 'idle',
    });
  };

  return {
    registerAgent,
    getAgent,
    assertAgentOwnedBy,
    listAgents,
    heartbeat,
    setCurrentTask,
  };
}
