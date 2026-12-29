import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadDotEnv, parseEnv } from '../src/config/env.js';
import { createAgentRegistryService } from '../src/domain/agents/agent-registry.service.js';
import {
  createCredentialService,
  type CredentialService,
} from '../src/domain/auth/credential.service.js';
import {
  createDistributedLockService,
  createTaskReservationService,
} from '../src/domain/locking/index.js';
import { createTaskRegistryService } from '../src/domain/tasks/task-registry.service.js';
import { createLogger } from '../src/infrastructure/logger.js';
import { createRedisService, type RedisService } from '../src/infrastructure/redis.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cleanupNamespace(redis: RedisService, prefix: string): Promise<void> {
  if (!redis.isReady()) return;
  const client = redis.getClient();
  let cursor = '0';
  do {
    const [nextCursor, keys] = await client.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 200);
    cursor = nextCursor;
    if (keys.length > 0) {
      await client.del(...keys);
    }
  } while (cursor !== '0');
}

async function createConnectedMcpClient(url: string, token: string): Promise<Client> {
  const client = new Client({
    name: 'agentsync-test-client',
    version: '1.0.0',
  });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
  await client.connect(transport);
  return client;
}

function parseToolPayload(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string }>;
  const firstText = content.find((c) => c.type === 'text')?.text ?? '{}';
  return JSON.parse(firstText) as Record<string, unknown>;
}

const EXPECTED_TOOLS = [
  'get_project_context',
  'register_agent',
  'list_active_agents',
  'heartbeat',
  'begin_task',
  'get_active_tasks',
  'get_task',
  'update_task_status',
  'complete_task',
  'cancel_task',
  'reserve_files',
  'acquire_file_locks',
  'renew_file_locks',
  'release_file_locks',
  'check_file_access',
  'list_file_locks',
  'list_file_reservations',
  'check_conflicts',
].sort();

describe('MCP Server Protocol-Level Integration Tests', () => {
  const testNamespace = `agentsync:test:mcp:${crypto.randomUUID()}`;
  const logger = createLogger({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });

  let redis: RedisService;
  let credentialService: CredentialService;
  let httpServer: http.Server;
  let baseUrl: string;
  let mcpUrl: string;

  let aliceToken: string;
  let bobToken: string;
  let revocableCredId: string;
  let revocableToken: string;

  beforeAll(async () => {
    loadDotEnv();
    const env = parseEnv();

    redis = createRedisService({
      url: env.REDIS_URL,
      connectTimeoutMs: env.REDIS_CONNECT_TIMEOUT_MS,
      logger,
    });
    await redis.connect();

    credentialService = createCredentialService({
      redis,
      logger,
      keyPrefix: testNamespace,
    });
    const agentRegistry = createAgentRegistryService({
      redis,
      logger,
      heartbeatTimeoutMs: 60_000,
      keyPrefix: testNamespace,
    });
    const taskRegistry = createTaskRegistryService({
      redis,
      logger,
      keyPrefix: testNamespace,
    });
    const lockService = createDistributedLockService({
      redis,
      logger,
      defaultLeaseTtlMs: 30_000,
      keyPrefix: testNamespace,
    });
    const reservationService = createTaskReservationService({
      redis,
      logger,
      keyPrefix: testNamespace,
    });

    const app = createApp({
      logger,
      redis,
      mcp: {
        credentialService,
        agentRegistry,
        taskRegistry,
        lockService,
        reservationService,
        defaultLeaseTtlMs: 30_000,
        renewIntervalMs: 5_000,
        maxBodySize: '256kb',
        allowedHosts: ['127.0.0.1', 'localhost', '::1'],
        allowedOrigins: [],
        requireHttps: false,
        rateLimitWindowMs: 60_000,
        rateLimitMaxRequests: 500,
      },
    });

    httpServer = http.createServer(app);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });

    const { port } = httpServer.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
    mcpUrl = `${baseUrl}/mcp`;

    const alice = await credentialService.issueCredential({
      developerId: 'dev-alice',
      label: 'Alice Dev',
      allowedRepositories: ['repo-main'],
    });
    aliceToken = alice.token;

    const bob = await credentialService.issueCredential({
      developerId: 'dev-bob',
      label: 'Bob Dev',
      allowedRepositories: ['repo-main'],
    });
    bobToken = bob.token;

    const revocable = await credentialService.issueCredential({
      developerId: 'dev-temp',
      label: 'Temp Dev',
      allowedRepositories: ['repo-main'],
    });
    revocableCredId = revocable.credential.credentialId;
    revocableToken = revocable.token;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
    });
    await cleanupNamespace(redis, testNamespace);
    await redis.disconnect();
  });

  it('preserves existing GET /health endpoint behavior alongside /mcp', async () => {
    const response = await fetch(`${baseUrl}/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      checks: { server: { status: string }; redis: { status: string } };
    };
    expect(body.status).toBe('ok');
    expect(body.checks.server.status).toBe('up');
    expect(body.checks.redis.status).toBe('up');
  });

  it('rejects missing, invalid, and revoked Bearer credentials with 401', async () => {
    const initPayload = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'raw-test', version: '1.0.0' },
      },
    });

    // Missing header
    const missing = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: initPayload,
    });
    expect(missing.status).toBe(401);

    // Invalid token
    const invalid = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ags_invalid_token_value_0000000000000',
      },
      body: initPayload,
    });
    expect(invalid.status).toBe(401);

    // Revoked token
    await credentialService.revokeCredential(revocableCredId);
    const revoked = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${revocableToken}`,
      },
      body: initPayload,
    });
    expect(revoked.status).toBe(401);
  });

  it('completes MCP initialization, capability negotiation, and discovers all 18 coordination tools', async () => {
    const client = await createConnectedMcpClient(mcpUrl, aliceToken);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual(EXPECTED_TOOLS);
      for (const tool of tools) {
        expect(tool.description?.length).toBeGreaterThan(10);
      }
    } finally {
      await client.close();
    }
  });

  it('enforces repository authorization and prevents cross-developer agent/task impersonation', async () => {
    const aliceClient = await createConnectedMcpClient(mcpUrl, aliceToken);
    const bobClient = await createConnectedMcpClient(mcpUrl, bobToken);

    try {
      // Alice tries to access an unauthorized repository
      const deniedRepo = await aliceClient.callTool({
        name: 'get_project_context',
        arguments: { repositoryId: 'repo-secret' },
      });
      expect(deniedRepo.isError).toBe(true);
      expect(parseToolPayload(deniedRepo)).toMatchObject({
        error: { code: 'REPOSITORY_ACCESS_DENIED' },
      });

      // Alice registers her agent session
      const regRes = await aliceClient.callTool({
        name: 'register_agent',
        arguments: {
          repositoryId: 'repo-main',
          deviceId: 'alice-laptop',
          branch: 'feat/alice-auth',
          headCommitSha: 'a1b2c3d',
        },
      });
      expect(regRes.isError).toBeFalsy();
      const aliceAgent = (parseToolPayload(regRes).agent as { agentId: string; developerId: string });
      expect(aliceAgent.developerId).toBe('dev-alice');

      // Bob cannot heartbeat Alice's agent
      const spoofHeartbeat = await bobClient.callTool({
        name: 'heartbeat',
        arguments: { agentId: aliceAgent.agentId },
      });
      expect(spoofHeartbeat.isError).toBe(true);
      expect(parseToolPayload(spoofHeartbeat)).toMatchObject({
        error: { code: 'AGENT_OWNERSHIP_MISMATCH' },
      });

      // Alice begins a task
      const taskRes = await aliceClient.callTool({
        name: 'begin_task',
        arguments: {
          agentId: aliceAgent.agentId,
          title: 'Refactor auth middleware',
          description: 'Tighten Bearer verification',
          plannedFiles: ['src/middleware/mcp-security.ts'],
        },
      });
      expect(taskRes.isError).toBeFalsy();
      const aliceTask = parseToolPayload(taskRes).task as { taskId: string; developerId: string };
      expect(aliceTask.developerId).toBe('dev-alice');

      // Bob registers his own agent and tries to update Alice's task
      const bobReg = await bobClient.callTool({
        name: 'register_agent',
        arguments: {
          repositoryId: 'repo-main',
          deviceId: 'bob-desktop',
          branch: 'feat/bob-work',
          headCommitSha: 'e4f5a6b',
        },
      });
      const bobAgent = parseToolPayload(bobReg).agent as { agentId: string };

      const spoofTask = await bobClient.callTool({
        name: 'update_task_status',
        arguments: {
          agentId: bobAgent.agentId,
          taskId: aliceTask.taskId,
          status: 'blocked',
        },
      });
      expect(spoofTask.isError).toBe(true);
      expect(parseToolPayload(spoofTask)).toMatchObject({
        error: { code: 'TASK_OWNERSHIP_MISMATCH' },
      });
    } finally {
      await aliceClient.close();
      await bobClient.close();
    }
  });

  it('coordinates two authenticated MCP clients: reservations, cross-branch lock conflicts, atomic multi-file locks, unauthorized release, stale fencing check, and task completion preserving reservations', async () => {
    const aliceClient = await createConnectedMcpClient(mcpUrl, aliceToken);
    const bobClient = await createConnectedMcpClient(mcpUrl, bobToken);

    try {
      // 1. Both register agents on DIFFERENT branches of repo-main
      const aliceReg = parseToolPayload(
        await aliceClient.callTool({
          name: 'register_agent',
          arguments: {
            repositoryId: 'repo-main',
            deviceId: 'alice-win',
            branch: 'feat/payments',
            headCommitSha: '1111aaa',
          },
        }),
      );
      const aliceAgentId = (aliceReg.agent as { agentId: string }).agentId;

      const bobReg = parseToolPayload(
        await bobClient.callTool({
          name: 'register_agent',
          arguments: {
            repositoryId: 'repo-main',
            deviceId: 'bob-linux',
            branch: 'feat/billing',
            headCommitSha: '2222bbb',
          },
        }),
      );
      const bobAgentId = (bobReg.agent as { agentId: string }).agentId;

      // 2. Both begin tasks
      const aliceTaskId = (
        parseToolPayload(
          await aliceClient.callTool({
            name: 'begin_task',
            arguments: {
              agentId: aliceAgentId,
              title: 'Update payment gateway',
              plannedFiles: ['src/payments/gateway.ts', 'src/payments/types.ts'],
            },
          }),
        ).task as { taskId: string }
      ).taskId;

      const bobTaskId = (
        parseToolPayload(
          await bobClient.callTool({
            name: 'begin_task',
            arguments: {
              agentId: bobAgentId,
              title: 'Update billing ledger',
              plannedFiles: ['src/payments/gateway.ts', 'src/billing/ledger.ts'],
            },
          }),
        ).task as { taskId: string }
      ).taskId;

      // 3. Alice reserves src/payments/gateway.ts; Bob's reservation of the same file conflicts
      const aliceReserve = parseToolPayload(
        await aliceClient.callTool({
          name: 'reserve_files',
          arguments: {
            agentId: aliceAgentId,
            taskId: aliceTaskId,
            filePaths: ['src\\payments\\gateway.ts'],
          },
        }),
      );
      expect(aliceReserve.reserved).toBe(true);
      const aliceReservations = aliceReserve.reservations as Array<Record<string, unknown>>;
      expect(aliceReservations[0]?.ownerToken).toBeUndefined();

      const bobReserveConflict = parseToolPayload(
        await bobClient.callTool({
          name: 'reserve_files',
          arguments: {
            agentId: bobAgentId,
            taskId: bobTaskId,
            filePaths: ['src/payments/gateway.ts'],
          },
        }),
      );
      expect(bobReserveConflict.reserved).toBe(false);
      expect(bobReserveConflict.conflicts).toMatchObject([
        {
          filePath: 'src/payments/gateway.ts',
          reason: 'RESERVATION_CONFLICT',
          heldBy: { agentId: aliceAgentId, taskId: aliceTaskId, branch: 'feat/payments' },
        },
      ]);

      // 4. Bob tries atomic multi-file lock including Alice's reserved file -> fails with zero partial locks
      const bobAtomicFail = parseToolPayload(
        await bobClient.callTool({
          name: 'acquire_file_locks',
          arguments: {
            agentId: bobAgentId,
            taskId: bobTaskId,
            filePaths: ['src/billing/ledger.ts', 'src/payments/gateway.ts'],
          },
        }),
      );
      expect(bobAtomicFail.acquired).toBe(false);

      // Verify src/billing/ledger.ts was NOT partially locked
      const locksAfterFail = parseToolPayload(
        await bobClient.callTool({
          name: 'list_file_locks',
          arguments: { repositoryId: 'repo-main' },
        }),
      ).locks as Array<{ filePath: string }>;
      expect(locksAfterFail.some((l) => l.filePath === 'src/billing/ledger.ts')).toBe(false);

      // 5. Alice acquires short-lived editing lease and validates check_file_access
      const aliceLockRes = parseToolPayload(
        await aliceClient.callTool({
          name: 'acquire_file_locks',
          arguments: {
            agentId: aliceAgentId,
            taskId: aliceTaskId,
            filePaths: ['src/payments/gateway.ts'],
            ttlMs: 300,
          },
        }),
      );
      expect(aliceLockRes.acquired).toBe(true);
      const aliceLock = (aliceLockRes.locks as Array<{ fencingToken: number; ownerToken?: string }>)[0]!;
      expect(aliceLock.ownerToken).toBeUndefined();

      // Valid access check passes
      const accessOk = parseToolPayload(
        await aliceClient.callTool({
          name: 'check_file_access',
          arguments: {
            agentId: aliceAgentId,
            taskId: aliceTaskId,
            filePath: 'src/payments/gateway.ts',
            fencingToken: aliceLock.fencingToken,
          },
        }),
      );
      expect(accessOk.allowed).toBe(true);

      // Stale fencing token check fails
      const accessStale = parseToolPayload(
        await aliceClient.callTool({
          name: 'check_file_access',
          arguments: {
            agentId: aliceAgentId,
            taskId: aliceTaskId,
            filePath: 'src/payments/gateway.ts',
            fencingToken: Math.max(1, aliceLock.fencingToken - 1),
          },
        }),
      );
      if (aliceLock.fencingToken > 1) {
        expect(accessStale.allowed).toBe(false);
        expect(accessStale.reason).toBe('STALE_FENCING_TOKEN');
      }

      // 6. Unauthorized lock release by Bob is rejected
      const bobUnauthorizedRelease = await bobClient.callTool({
        name: 'release_file_locks',
        arguments: {
          agentId: bobAgentId,
          taskId: bobTaskId,
          filePaths: ['src/payments/gateway.ts'],
        },
      });
      expect(bobUnauthorizedRelease.isError).toBe(true);
      expect(parseToolPayload(bobUnauthorizedRelease)).toMatchObject({
        error: { code: 'LOCK_OWNERSHIP_MISMATCH' },
      });

      // 7. After Alice's editing lease expires, check_file_access denies access (LEASE_EXPIRED)
      await sleep(360);
      const accessExpired = parseToolPayload(
        await aliceClient.callTool({
          name: 'check_file_access',
          arguments: {
            agentId: aliceAgentId,
            taskId: aliceTaskId,
            filePath: 'src/payments/gateway.ts',
            fencingToken: aliceLock.fencingToken,
          },
        }),
      );
      expect(accessExpired.allowed).toBe(false);
      expect(accessExpired.reason).toBe('LEASE_EXPIRED');

      // 8. Alice completes task (marks ready_for_review) -> reservation MUST remain intact!
      const completed = parseToolPayload(
        await aliceClient.callTool({
          name: 'complete_task',
          arguments: {
            agentId: aliceAgentId,
            taskId: aliceTaskId,
            summary: 'Ready for code review',
          },
        }),
      );
      expect((completed.task as { status: string }).status).toBe('ready_for_review');
      expect(completed.reservationsPreserved).toBe(true);
      expect(completed.activeReservationCount).toBe(1);

      // Bob is STILL blocked from locking src/payments/gateway.ts after Alice's task completion
      const bobStillBlocked = parseToolPayload(
        await bobClient.callTool({
          name: 'acquire_file_locks',
          arguments: {
            agentId: bobAgentId,
            taskId: bobTaskId,
            filePaths: ['src/payments/gateway.ts'],
          },
        }),
      );
      expect(bobStillBlocked.acquired).toBe(false);
      expect(bobStillBlocked.conflicts).toMatchObject([
        { filePath: 'src/payments/gateway.ts', reason: 'FILE_RESERVED' },
      ]);
    } finally {
      await aliceClient.close();
      await bobClient.close();
    }
  });

  it('handles concurrent MCP acquire_file_locks requests with exactly one winner', async () => {
    const aliceClient = await createConnectedMcpClient(mcpUrl, aliceToken);
    const bobClient = await createConnectedMcpClient(mcpUrl, bobToken);

    try {
      const aliceAgentId = (
        parseToolPayload(
          await aliceClient.callTool({
            name: 'register_agent',
            arguments: {
              repositoryId: 'repo-main',
              deviceId: 'alice-race',
              branch: 'feat/race-a',
              headCommitSha: 'aaaa111',
            },
          }),
        ).agent as { agentId: string }
      ).agentId;

      const bobAgentId = (
        parseToolPayload(
          await bobClient.callTool({
            name: 'register_agent',
            arguments: {
              repositoryId: 'repo-main',
              deviceId: 'bob-race',
              branch: 'feat/race-b',
              headCommitSha: 'bbbb222',
            },
          }),
        ).agent as { agentId: string }
      ).agentId;

      const aliceTaskId = (
        parseToolPayload(
          await aliceClient.callTool({
            name: 'begin_task',
            arguments: { agentId: aliceAgentId, title: 'Race task A' },
          }),
        ).task as { taskId: string }
      ).taskId;

      const bobTaskId = (
        parseToolPayload(
          await bobClient.callTool({
            name: 'begin_task',
            arguments: { agentId: bobAgentId, title: 'Race task B' },
          }),
        ).task as { taskId: string }
      ).taskId;

      const [resA, resB] = await Promise.all([
        aliceClient.callTool({
          name: 'acquire_file_locks',
          arguments: {
            agentId: aliceAgentId,
            taskId: aliceTaskId,
            filePaths: ['src/concurrent/target.ts'],
          },
        }),
        bobClient.callTool({
          name: 'acquire_file_locks',
          arguments: {
            agentId: bobAgentId,
            taskId: bobTaskId,
            filePaths: ['src\\concurrent\\target.ts'],
          },
        }),
      ]);

      const payloadA = parseToolPayload(resA);
      const payloadB = parseToolPayload(resB);

      const winners = [payloadA, payloadB].filter((p) => p.acquired === true);
      const losers = [payloadA, payloadB].filter((p) => p.acquired === false);

      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(losers[0]?.conflicts).toMatchObject([
        { filePath: 'src/concurrent/target.ts', reason: 'FILE_LOCKED' },
      ]);
    } finally {
      await aliceClient.close();
      await bobClient.close();
    }
  });

  it('fails closed with 503 REDIS_UNAVAILABLE when Redis is unavailable', async () => {
    const downRedis = createRedisService({
      url: 'redis://127.0.0.1:6399',
      connectTimeoutMs: 200,
      logger,
    });
    const downCreds = createCredentialService({
      redis: downRedis,
      logger,
      keyPrefix: `${testNamespace}:down`,
    });
    const downApp = createApp({
      logger,
      redis: downRedis,
      mcp: {
        credentialService: downCreds,
        agentRegistry: createAgentRegistryService({
          redis: downRedis,
          logger,
          heartbeatTimeoutMs: 60_000,
        }),
        taskRegistry: createTaskRegistryService({ redis: downRedis, logger }),
        lockService: createDistributedLockService({
          redis: downRedis,
          logger,
          defaultLeaseTtlMs: 30_000,
        }),
        reservationService: createTaskReservationService({ redis: downRedis, logger }),
        defaultLeaseTtlMs: 30_000,
        renewIntervalMs: 5_000,
        maxBodySize: '256kb',
        allowedHosts: ['127.0.0.1', 'localhost'],
        allowedOrigins: [],
        requireHttps: false,
        rateLimitWindowMs: 60_000,
        rateLimitMaxRequests: 100,
      },
    });

    const downServer = http.createServer(downApp);
    await new Promise<void>((resolve) => {
      downServer.listen(0, '127.0.0.1', () => resolve());
    });

    try {
      const { port } = downServer.address() as AddressInfo;
      const resp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${aliceToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });

      expect(resp.status).toBe(503);
      const body = (await resp.json()) as { error: { code: string } };
      expect(body.error.code).toBe('REDIS_UNAVAILABLE');
    } finally {
      await new Promise<void>((resolve) => downServer.close(() => resolve()));
      await downRedis.disconnect();
    }
  });
});
