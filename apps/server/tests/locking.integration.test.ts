import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadDotEnv, parseEnv } from '../src/config/env.js';
import {
  createDistributedLockService,
  createTaskReservationService,
  type DistributedLockService,
  type TaskReservationService,
} from '../src/domain/locking/index.js';
import {
  LeaseExpiredError,
  LockNotFoundError,
  LockOwnershipMismatchError,
  RedisUnavailableError,
  StaleFencingTokenError,
} from '../src/errors/lock-errors.js';
import { createLogger } from '../src/infrastructure/logger.js';
import { createRedisService, type RedisService } from '../src/infrastructure/redis.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deletes only keys belonging to the isolated test namespace using SCAN + DEL.
 * Never flushes the Redis database.
 */
async function cleanupNamespace(redis: RedisService, prefix: string): Promise<void> {
  if (!redis.isReady()) {
    return;
  }

  const client = redis.getClient();
  let cursor = '0';
  const pattern = `${prefix}:*`;

  do {
    const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
    cursor = nextCursor;
    if (keys.length > 0) {
      await client.del(...keys);
    }
  } while (cursor !== '0');
}

describe('Redis-backed Distributed Locking & Task Reservations', () => {
  const testNamespace = `agentsync:test:${crypto.randomUUID()}`;
  const logger = createLogger({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });

  let redis: RedisService;
  let lockService: DistributedLockService;
  let reservationService: TaskReservationService;

  beforeAll(async () => {
    loadDotEnv();
    const env = parseEnv();
    redis = createRedisService({
      url: env.REDIS_URL,
      connectTimeoutMs: env.REDIS_CONNECT_TIMEOUT_MS,
      logger,
    });
    await redis.connect();

    lockService = createDistributedLockService({
      redis,
      logger,
      defaultLeaseTtlMs: 30_000,
      keyPrefix: testNamespace,
    });

    reservationService = createTaskReservationService({
      redis,
      logger,
      keyPrefix: testNamespace,
    });
  });

  afterAll(async () => {
    await cleanupNamespace(redis, testNamespace);
    await redis.disconnect();
  });

  it('acquires a single file lock, retrieves it, verifies ownership, and lists active locks', async () => {
    const repoId = 'repo-single';
    const result = await lockService.acquireLock({
      repositoryId: repoId,
      filePath: 'src\\services\\auth.ts',
      agentId: 'agent-1',
      taskId: 'task-1',
      branch: 'feat/auth',
    });

    expect(result.acquired).toBe(true);
    if (!result.acquired) return;

    const [lock] = result.locks;
    expect(lock).toBeDefined();
    expect(lock!.filePath).toBe('src/services/auth.ts');
    expect(lock!.fencingToken).toBeGreaterThan(0);
    expect(lock!.ownerToken.length).toBeGreaterThanOrEqual(32);

    const fetched = await lockService.getLock({
      repositoryId: repoId,
      filePath: './src/services/auth.ts',
    });
    expect(fetched).toEqual(lock);

    const ownership = await lockService.checkOwnership({
      repositoryId: repoId,
      filePath: 'src/services/auth.ts',
      ownerToken: lock!.ownerToken,
    });
    expect(ownership.isOwner).toBe(true);
    expect(ownership.lock?.fencingToken).toBe(lock!.fencingToken);

    const active = await lockService.listActiveLocks(repoId);
    expect(active).toHaveLength(1);
    expect(active[0]?.filePath).toBe('src/services/auth.ts');
  });

  it('allows only one winner during simultaneous acquisition of the same file by two agents', async () => {
    const repoId = 'repo-concurrent';
    const [resA, resB] = await Promise.all([
      lockService.acquireLock({
        repositoryId: repoId,
        filePath: 'src/shared/config.ts',
        agentId: 'agent-a',
        taskId: 'task-a',
        branch: 'feat/a',
      }),
      lockService.acquireLock({
        repositoryId: repoId,
        filePath: 'src\\shared\\config.ts',
        agentId: 'agent-b',
        taskId: 'task-b',
        branch: 'feat/b',
      }),
    ]);

    const winners = [resA, resB].filter((r) => r.acquired);
    const losers = [resA, resB].filter((r) => !r.acquired);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]?.conflicts[0]?.reason).toBe('FILE_LOCKED');
    expect((losers[0]?.conflicts[0]?.heldBy as Record<string, unknown>)?.ownerToken).toBeUndefined();
  });

  it('grants independent locks on different files simultaneously', async () => {
    const repoId = 'repo-independent';
    const [resA, resB] = await Promise.all([
      lockService.acquireLock({
        repositoryId: repoId,
        filePath: 'src/module-a.ts',
        agentId: 'agent-a',
        taskId: 'task-a',
        branch: 'feat/a',
      }),
      lockService.acquireLock({
        repositoryId: repoId,
        filePath: 'src/module-b.ts',
        agentId: 'agent-b',
        taskId: 'task-b',
        branch: 'feat/b',
      }),
    ]);

    expect(resA.acquired).toBe(true);
    expect(resB.acquired).toBe(true);
  });

  it('prevents locking the same file on different Git branches', async () => {
    const repoId = 'repo-branches';
    const first = await lockService.acquireLock({
      repositoryId: repoId,
      filePath: 'src/core/engine.ts',
      agentId: 'agent-1',
      taskId: 'task-branch-1',
      branch: 'feat/branch-alpha',
    });
    expect(first.acquired).toBe(true);

    const second = await lockService.acquireLock({
      repositoryId: repoId,
      filePath: 'src/core/engine.ts',
      agentId: 'agent-2',
      taskId: 'task-branch-2',
      branch: 'feat/branch-beta',
    });
    expect(second.acquired).toBe(false);
    if (!second.acquired) {
      expect(second.conflicts).toHaveLength(1);
      expect(second.conflicts[0]).toMatchObject({
        repositoryId: repoId,
        filePath: 'src/core/engine.ts',
        reason: 'FILE_LOCKED',
        heldBy: {
          agentId: 'agent-1',
          taskId: 'task-branch-1',
          branch: 'feat/branch-alpha',
        },
      });
    }
  });

  it('acquires multiple files atomically and leaves no partial locks when one file is unavailable', async () => {
    const repoId = 'repo-atomic-multi';

    // Agent 1 holds file-2
    const blocker = await lockService.acquireLock({
      repositoryId: repoId,
      filePath: 'src/file-2.ts',
      agentId: 'agent-1',
      taskId: 'task-1',
      branch: 'feat/1',
    });
    expect(blocker.acquired).toBe(true);

    // Agent 2 tries to acquire file-1, file-2, file-3 atomically -> must fail with zero partial locks
    const failedMulti = await lockService.acquireLocks({
      repositoryId: repoId,
      filePaths: ['src/file-1.ts', 'src/file-2.ts', 'src/file-3.ts'],
      agentId: 'agent-2',
      taskId: 'task-2',
      branch: 'feat/2',
    });

    expect(failedMulti.acquired).toBe(false);
    if (!failedMulti.acquired) {
      expect(failedMulti.conflicts).toHaveLength(1);
      expect(failedMulti.conflicts[0]?.filePath).toBe('src/file-2.ts');
    }

    // Verify neither file-1 nor file-3 was partially locked
    expect(await lockService.getLock({ repositoryId: repoId, filePath: 'src/file-1.ts' })).toBeNull();
    expect(await lockService.getLock({ repositoryId: repoId, filePath: 'src/file-3.ts' })).toBeNull();

    // Agent 2 acquires file-1 and file-3 atomically -> both succeed with monotonic fencing tokens
    const succeededMulti = await lockService.acquireLocks({
      repositoryId: repoId,
      filePaths: ['src/file-1.ts', 'src/file-3.ts'],
      agentId: 'agent-2',
      taskId: 'task-2',
      branch: 'feat/2',
    });

    expect(succeededMulti.acquired).toBe(true);
    if (succeededMulti.acquired) {
      expect(succeededMulti.locks).toHaveLength(2);
      expect(succeededMulti.locks[1]!.fencingToken).toBeGreaterThan(
        succeededMulti.locks[0]!.fencingToken,
      );
    }
  });

  it('supports idempotent repeated acquisition from the same valid owner', async () => {
    const repoId = 'repo-idempotent';
    const first = await lockService.acquireLock({
      repositoryId: repoId,
      filePath: 'src/idempotent.ts',
      agentId: 'agent-1',
      taskId: 'task-1',
      branch: 'feat/idem',
    });
    expect(first.acquired).toBe(true);
    if (!first.acquired) return;

    const originalLock = first.locks[0]!;
    const second = await lockService.acquireLock({
      repositoryId: repoId,
      filePath: 'src/idempotent.ts',
      agentId: 'agent-1',
      taskId: 'task-1',
      branch: 'feat/idem',
      ownerToken: originalLock.ownerToken,
    });

    expect(second.acquired).toBe(true);
    if (second.acquired) {
      expect(second.locks[0]!.fencingToken).toBe(originalLock.fencingToken);
      expect(second.locks[0]!.ownerToken).toBe(originalLock.ownerToken);
    }
  });

  it('expires locks after TTL and allows new acquisition with a strictly higher fencing token', async () => {
    const repoId = 'repo-expiry';
    const first = await lockService.acquireLock({
      repositoryId: repoId,
      filePath: 'src/ephemeral.ts',
      agentId: 'agent-1',
      taskId: 'task-1',
      branch: 'feat/ttl',
      ttlMs: 250,
    });
    expect(first.acquired).toBe(true);
    if (!first.acquired) return;

    const expiredLock = first.locks[0]!;
    await sleep(350);

    // Renewal after expiration must fail with LEASE_EXPIRED
    await expect(
      lockService.renewLock({
        repositoryId: repoId,
        filePath: 'src/ephemeral.ts',
        ownerToken: expiredLock.ownerToken,
      }),
    ).rejects.toThrow(LeaseExpiredError);

    // Another agent can now acquire with a higher fencing token
    const second = await lockService.acquireLock({
      repositoryId: repoId,
      filePath: 'src/ephemeral.ts',
      agentId: 'agent-2',
      taskId: 'task-2',
      branch: 'feat/ttl-2',
    });
    expect(second.acquired).toBe(true);
    if (!second.acquired) return;

    const newerLock = second.locks[0]!;
    expect(newerLock.fencingToken).toBeGreaterThan(expiredLock.fencingToken);

    // Stale client cannot renew or release the newer client's lock
    await expect(
      lockService.renewLock({
        repositoryId: repoId,
        filePath: 'src/ephemeral.ts',
        ownerToken: expiredLock.ownerToken,
        expectedFencingToken: expiredLock.fencingToken,
      }),
    ).rejects.toThrow(StaleFencingTokenError);

    await expect(
      lockService.releaseLock({
        repositoryId: repoId,
        filePath: 'src/ephemeral.ts',
        ownerToken: expiredLock.ownerToken,
      }),
    ).rejects.toThrow(LockOwnershipMismatchError);
  });

  it('validates ownership on lock renewal and release', async () => {
    const repoId = 'repo-renew-release';
    const acquired = await lockService.acquireLock({
      repositoryId: repoId,
      filePath: 'src/service.ts',
      agentId: 'agent-1',
      taskId: 'task-1',
      branch: 'feat/service',
      ttlMs: 1_000,
    });
    expect(acquired.acquired).toBe(true);
    if (!acquired.acquired) return;

    const lock = acquired.locks[0]!;
    await sleep(30);

    // Wrong owner token rejected
    await expect(
      lockService.renewLock({
        repositoryId: repoId,
        filePath: 'src/service.ts',
        ownerToken: 'wrong-owner-token-0000000000000000',
      }),
    ).rejects.toThrow(LockOwnershipMismatchError);

    // Matching owner token renews lease
    const renewed = await lockService.renewLock({
      repositoryId: repoId,
      filePath: 'src/service.ts',
      ownerToken: lock.ownerToken,
      ttlMs: 5_000,
      expectedFencingToken: lock.fencingToken,
    });
    expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(lock.expiresAt));
    expect(renewed.fencingToken).toBe(lock.fencingToken);

    // Wrong owner token cannot release
    await expect(
      lockService.releaseLock({
        repositoryId: repoId,
        filePath: 'src/service.ts',
        ownerToken: 'wrong-owner-token-0000000000000000',
      }),
    ).rejects.toThrow(LockOwnershipMismatchError);

    // Valid owner releases cleanly
    const released = await lockService.releaseLock({
      repositoryId: repoId,
      filePath: 'src/service.ts',
      ownerToken: lock.ownerToken,
    });
    expect(released.filePath).toBe('src/service.ts');
    expect(await lockService.getLock({ repositoryId: repoId, filePath: 'src/service.ts' })).toBeNull();

    // Releasing a non-existent file throws LOCK_NOT_FOUND
    await expect(
      lockService.releaseLock({
        repositoryId: repoId,
        filePath: 'src/never-locked.ts',
        ownerToken: lock.ownerToken,
      }),
    ).rejects.toThrow(LockNotFoundError);
  });

  it('persists task reservations after lease expiration, blocks other tasks, and allows authorized reacquisition & handover', async () => {
    const repoId = 'repo-reservation';
    const filePath = 'src/payments/checkout.ts';

    // 1. Create a persistent task reservation
    const resResult = await reservationService.reserveFile({
      repositoryId: repoId,
      filePath,
      agentId: 'agent-1',
      taskId: 'task-checkout',
      branch: 'feat/checkout',
    });
    expect(resResult.reserved).toBe(true);
    if (!resResult.reserved) return;

    const reservation = resResult.reservations[0]!;
    expect(reservation.state).toBe('active');

    // 2. Acquire a short-lived editing lease using the reservation's authorized ownerToken
    const lease1 = await lockService.acquireLock({
      repositoryId: repoId,
      filePath,
      agentId: 'agent-1',
      taskId: 'task-checkout',
      branch: 'feat/checkout',
      ownerToken: reservation.ownerToken,
      ttlMs: 250,
    });
    expect(lease1.acquired).toBe(true);
    if (!lease1.acquired) return;

    // 3. Wait for editing lease to expire
    await sleep(350);
    expect(await lockService.getLock({ repositoryId: repoId, filePath })).toBeNull();

    // 4. Verify task reservation STILL exists after lease expiration
    const persistedRes = await reservationService.getReservation({ repositoryId: repoId, filePath });
    expect(persistedRes).not.toBeNull();
    expect(persistedRes?.state).toBe('active');
    expect(persistedRes?.taskId).toBe('task-checkout');

    // 5. Another task MUST NOT acquire the reserved file
    const blockedOther = await lockService.acquireLock({
      repositoryId: repoId,
      filePath,
      agentId: 'agent-2',
      taskId: 'task-other',
      branch: 'feat/other',
    });
    expect(blockedOther.acquired).toBe(false);
    if (!blockedOther.acquired) {
      expect(blockedOther.conflicts[0]?.reason).toBe('FILE_RESERVED');
      expect(blockedOther.conflicts[0]?.heldBy.taskId).toBe('task-checkout');
    }

    // Read-only conflict detection also reports FILE_RESERVED
    const detected = await lockService.detectConflicts({
      repositoryId: repoId,
      filePaths: [filePath],
      agentId: 'agent-2',
      taskId: 'task-other',
      branch: 'feat/other',
    });
    expect(detected).toHaveLength(1);
    expect(detected[0]?.reason).toBe('FILE_RESERVED');

    // 6. Existing task's authorized owner CAN safely reacquire the expired editing lease
    const lease2 = await lockService.acquireLock({
      repositoryId: repoId,
      filePath,
      agentId: 'agent-1',
      taskId: 'task-checkout',
      branch: 'feat/checkout',
      ownerToken: reservation.ownerToken,
    });
    expect(lease2.acquired).toBe(true);
    if (lease2.acquired) {
      expect(lease2.locks[0]!.fencingToken).toBeGreaterThan(lease1.locks[0]!.fencingToken);
    }

    // 7. Authorized handover transfers reservation to task-other and issues a higher fencing token
    const handedOver = await reservationService.handoverReservation({
      repositoryId: repoId,
      filePath,
      ownerToken: reservation.ownerToken,
      newOwner: {
        agentId: 'agent-2',
        taskId: 'task-other',
        branch: 'feat/other',
      },
    });
    expect(handedOver.taskId).toBe('task-other');
    expect(handedOver.fencingToken).toBeGreaterThan(reservation.fencingToken);

    // 8. New task owner can now acquire the editing lease, then mark reservation integrated
    const newOwnerLease = await lockService.acquireLock({
      repositoryId: repoId,
      filePath,
      agentId: 'agent-2',
      taskId: 'task-other',
      branch: 'feat/other',
      ownerToken: handedOver.ownerToken,
    });
    expect(newOwnerLease.acquired).toBe(true);

    const integrated = await reservationService.markIntegrated({
      repositoryId: repoId,
      filePath,
      ownerToken: handedOver.ownerToken,
    });
    expect(integrated.state).toBe('integrated');
    expect(await reservationService.getReservation({ repositoryId: repoId, filePath })).toBeNull();
  });

  it('fails closed with REDIS_UNAVAILABLE when Redis is disconnected', async () => {
    const unavailableRedis = createRedisService({
      url: 'redis://127.0.0.1:6399',
      connectTimeoutMs: 250,
      logger,
    });

    const disconnectedLockService = createDistributedLockService({
      redis: unavailableRedis,
      logger,
      defaultLeaseTtlMs: 30_000,
      keyPrefix: `${testNamespace}:down`,
    });

    const disconnectedReservationService = createTaskReservationService({
      redis: unavailableRedis,
      logger,
      keyPrefix: `${testNamespace}:down`,
    });

    await expect(
      disconnectedLockService.acquireLock({
        repositoryId: 'repo-down',
        filePath: 'src/index.ts',
        agentId: 'agent-1',
        taskId: 'task-1',
        branch: 'main',
      }),
    ).rejects.toThrow(RedisUnavailableError);

    await expect(
      disconnectedReservationService.reserveFile({
        repositoryId: 'repo-down',
        filePath: 'src/index.ts',
        agentId: 'agent-1',
        taskId: 'task-1',
        branch: 'main',
      }),
    ).rejects.toThrow(RedisUnavailableError);

    await unavailableRedis.disconnect();
  });
});
