import {
  pathCasePolicySchema,
  publicFileLockSchema,
  publicTaskReservationSchema,
  type AuthenticatedDeveloper,
  type FileLock,
  type PublicFileLock,
  type PublicTaskReservation,
  type TaskReservation,
} from '@agentsync/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AgentRegistryService } from '../domain/agents/agent-registry.service.js';
import type { CredentialService } from '../domain/auth/credential.service.js';
import {
  normalizeRepoRelativePath,
  normalizeRepoRelativePaths,
  type DistributedLockService,
  type TaskReservationService,
} from '../domain/locking/index.js';
import type { TaskRegistryService } from '../domain/tasks/task-registry.service.js';
import { AppError } from '../errors/app-error.js';
import { ForbiddenError } from '../errors/auth-errors.js';
import type { AppLogger } from '../infrastructure/logger.js';

export interface McpToolDependencies {
  auth: AuthenticatedDeveloper;
  logger: AppLogger;
  credentialService: CredentialService;
  agentRegistry: AgentRegistryService;
  taskRegistry: TaskRegistryService;
  lockService: DistributedLockService;
  reservationService: TaskReservationService;
  defaultLeaseTtlMs: number;
  renewIntervalMs: number;
}

function toPublicLock(lock: FileLock): PublicFileLock {
  return publicFileLockSchema.parse({
    repositoryId: lock.repositoryId,
    filePath: lock.filePath,
    casePolicy: lock.casePolicy,
    agentId: lock.agentId,
    taskId: lock.taskId,
    branch: lock.branch,
    fencingToken: lock.fencingToken,
    lease: lock.lease,
    expiresAt: lock.expiresAt,
  });
}

function toPublicReservation(res: TaskReservation): PublicTaskReservation {
  return publicTaskReservationSchema.parse({
    reservationId: res.reservationId,
    repositoryId: res.repositoryId,
    filePath: res.filePath,
    casePolicy: res.casePolicy,
    agentId: res.agentId,
    taskId: res.taskId,
    branch: res.branch,
    fencingToken: res.fencingToken,
    state: res.state,
    createdAt: res.createdAt,
    updatedAt: res.updatedAt,
    releasedAt: res.releasedAt ?? null,
  });
}

function okResult(payload: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function errorResult(error: unknown, logger: AppLogger, toolName: string) {
  if (error instanceof AppError) {
    const payload: Record<string, unknown> = {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
    return {
      isError: true as const,
      content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    };
  }

  logger.error({ err: error, toolName }, 'Unhandled error during MCP tool invocation');
  const payload = {
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred while executing the tool',
    },
  };
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
  };
}

export function createAgentSyncMcpServer(deps: McpToolDependencies): McpServer {
  const {
    auth,
    credentialService,
    agentRegistry,
    taskRegistry,
    lockService,
    reservationService,
    defaultLeaseTtlMs,
    renewIntervalMs,
  } = deps;
  const logger = deps.logger.child({
    component: 'mcp-tools',
    developerId: auth.developerId,
  });

  const server = new McpServer({
    name: 'agentsync-mcp-server',
    version: '0.3.0',
  });

  const wrap = <TArgs>(
    toolName: string,
    handler: (args: TArgs) => Promise<Record<string, unknown>>,
  ) => {
    return async (args: TArgs) => {
      try {
        const result = await handler(args);
        return okResult(result);
      } catch (error) {
        return errorResult(error, logger, toolName);
      }
    };
  };

  // =========================================================================
  // Project & Agent Tools
  // =========================================================================

  server.registerTool(
    'get_project_context',
    {
      title: 'Get Project Context',
      description:
        'Retrieve current coordination state for a repository, including active agents, active tasks, active file locks, and persistent file reservations. Call this at the start of a session before planning edits.',
      inputSchema: {
        repositoryId: z.string().trim().min(1).describe('Target repository identifier'),
      },
    },
    wrap('get_project_context', async ({ repositoryId }) => {
      credentialService.assertRepositoryAccess(auth, repositoryId);
      const [activeAgents, activeTasks, activeLocks, activeReservations] = await Promise.all([
        agentRegistry.listAgents({ repositoryId, includeOffline: false }),
        taskRegistry.listTasks({ repositoryId, activeOnly: true }),
        lockService.listActiveLocks(repositoryId),
        reservationService.listActiveReservations(repositoryId),
      ]);

      return {
        repositoryId,
        authenticatedDeveloperId: auth.developerId,
        leasePolicy: {
          defaultLeaseTtlMs,
          renewIntervalMs,
        },
        activeAgents,
        activeTasks,
        activeLocks: activeLocks.map(toPublicLock),
        activeReservations: activeReservations.map(toPublicReservation),
      };
    }),
  );

  server.registerTool(
    'register_agent',
    {
      title: 'Register Agent Session',
      description:
        'Register or refresh an Antigravity agent session bound to the authenticated developer, repository, device, Git branch, and HEAD commit SHA.',
      inputSchema: {
        repositoryId: z.string().trim().min(1).describe('Repository identifier'),
        deviceId: z.string().trim().min(1).describe('Unique workstation or device identifier'),
        branch: z.string().trim().min(1).describe('Current Git branch name'),
        headCommitSha: z.string().trim().min(4).describe('Current Git HEAD commit SHA'),
        agentId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Optional existing agentId owned by the authenticated developer to resume'),
      },
    },
    wrap('register_agent', async ({ repositoryId, deviceId, branch, headCommitSha, agentId }) => {
      credentialService.assertRepositoryAccess(auth, repositoryId);
      const agent = await agentRegistry.registerAgent({
        agentId,
        developerId: auth.developerId,
        deviceId,
        repositoryId,
        branch,
        headCommitSha,
      });
      return { agent };
    }),
  );

  server.registerTool(
    'list_active_agents',
    {
      title: 'List Active Agents',
      description:
        'List registered agent sessions for a repository with live presence status (online, idle, or offline).',
      inputSchema: {
        repositoryId: z.string().trim().min(1).describe('Repository identifier'),
        includeOffline: z
          .boolean()
          .default(false)
          .describe('Whether to include agents whose heartbeats have timed out'),
      },
    },
    wrap('list_active_agents', async ({ repositoryId, includeOffline }) => {
      credentialService.assertRepositoryAccess(auth, repositoryId);
      const agents = await agentRegistry.listAgents({ repositoryId, includeOffline });
      return { repositoryId, agents };
    }),
  );

  server.registerTool(
    'heartbeat',
    {
      title: 'Agent Heartbeat',
      description:
        'Send a presence heartbeat for an owned agent session and optionally update its branch, HEAD commit SHA, or status.',
      inputSchema: {
        agentId: z.string().trim().min(1).describe('Owned agent session ID'),
        branch: z.string().trim().min(1).optional().describe('Updated Git branch name'),
        headCommitSha: z.string().trim().min(4).optional().describe('Updated Git HEAD commit SHA'),
        status: z.enum(['online', 'idle']).optional().describe('Current agent activity status'),
      },
    },
    wrap('heartbeat', async ({ agentId, branch, headCommitSha, status }) => {
      const existing = await agentRegistry.assertAgentOwnedBy(agentId, auth.developerId);
      credentialService.assertRepositoryAccess(auth, existing.repositoryId);
      const agent = await agentRegistry.heartbeat({
        agentId,
        developerId: auth.developerId,
        branch,
        headCommitSha,
        status,
      });
      return { agent };
    }),
  );

  // =========================================================================
  // Task Tools
  // =========================================================================

  server.registerTool(
    'begin_task',
    {
      title: 'Begin Task',
      description:
        'Create a persistent coordination task for an owned agent session, declaring its title, description, branch, base commit, and planned files before reserving or locking files.',
      inputSchema: {
        agentId: z.string().trim().min(1).describe('Owned agent session ID'),
        title: z.string().trim().min(1).describe('Concise task title'),
        description: z.string().default('').describe('Detailed task intent and scope'),
        branch: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Git branch for this task (defaults to the agent session branch)'),
        baseCommitSha: z
          .string()
          .trim()
          .min(4)
          .optional()
          .describe('Base commit SHA (defaults to the agent session HEAD commit SHA)'),
        plannedFiles: z
          .array(z.string().min(1))
          .default([])
          .describe('Repository-relative paths planned to be modified'),
        casePolicy: pathCasePolicySchema.default('case-sensitive'),
      },
    },
    wrap(
      'begin_task',
      async ({ agentId, title, description, branch, baseCommitSha, plannedFiles, casePolicy }) => {
        const agent = await agentRegistry.assertAgentOwnedBy(agentId, auth.developerId);
        credentialService.assertRepositoryAccess(auth, agent.repositoryId);

        const task = await taskRegistry.beginTask({
          agentId: agent.agentId,
          developerId: auth.developerId,
          repositoryId: agent.repositoryId,
          branch: branch ?? agent.branch,
          baseCommitSha: baseCommitSha ?? agent.headCommitSha,
          title,
          description,
          plannedFiles,
          casePolicy,
        });

        await agentRegistry.setCurrentTask(agent.agentId, auth.developerId, task.taskId);
        return { task };
      },
    ),
  );

  server.registerTool(
    'get_active_tasks',
    {
      title: 'Get Active Tasks',
      description:
        'List all non-cancelled tasks (in_progress, blocked, ready_for_review) in a repository so agents can coordinate and avoid overlapping work.',
      inputSchema: {
        repositoryId: z.string().trim().min(1).describe('Repository identifier'),
      },
    },
    wrap('get_active_tasks', async ({ repositoryId }) => {
      credentialService.assertRepositoryAccess(auth, repositoryId);
      const tasks = await taskRegistry.listTasks({ repositoryId, activeOnly: true });
      return { repositoryId, tasks };
    }),
  );

  server.registerTool(
    'get_task',
    {
      title: 'Get Task Details',
      description:
        'Retrieve a specific task record along with its active file reservations and editing leases.',
      inputSchema: {
        taskId: z.string().trim().min(1).describe('Task identifier'),
      },
    },
    wrap('get_task', async ({ taskId }) => {
      const task = await taskRegistry.getTask(taskId);
      if (!task) {
        return { found: false, task: null };
      }
      credentialService.assertRepositoryAccess(auth, task.repositoryId);

      const [allLocks, allReservations] = await Promise.all([
        lockService.listActiveLocks(task.repositoryId),
        reservationService.listActiveReservations(task.repositoryId),
      ]);

      return {
        found: true,
        task,
        activeLocks: allLocks.filter((l) => l.taskId === task.taskId).map(toPublicLock),
        activeReservations: allReservations
          .filter((r) => r.taskId === task.taskId)
          .map(toPublicReservation),
      };
    }),
  );

  server.registerTool(
    'update_task_status',
    {
      title: 'Update Task Status',
      description:
        'Update progress status (in_progress, blocked, ready_for_review), description, or planned files for an owned task.',
      inputSchema: {
        agentId: z.string().trim().min(1).describe('Owned agent session ID'),
        taskId: z.string().trim().min(1).describe('Owned task ID'),
        status: z.enum(['in_progress', 'blocked', 'ready_for_review']),
        description: z.string().optional(),
        plannedFiles: z.array(z.string().min(1)).optional(),
        casePolicy: pathCasePolicySchema.default('case-sensitive'),
      },
    },
    wrap(
      'update_task_status',
      async ({ agentId, taskId, status, description, plannedFiles, casePolicy }) => {
        const agent = await agentRegistry.assertAgentOwnedBy(agentId, auth.developerId);
        credentialService.assertRepositoryAccess(auth, agent.repositoryId);
        const task = await taskRegistry.updateTaskStatus({
          taskId,
          agentId: agent.agentId,
          developerId: auth.developerId,
          status,
          description,
          plannedFiles,
          casePolicy,
        });
        return { task };
      },
    ),
  );

  server.registerTool(
    'complete_task',
    {
      title: 'Complete Task (Mark Ready for Review)',
      description:
        'Mark an owned task as ready_for_review. Preserves all persistent file reservations until changes are confirmed integrated so other agents cannot overwrite unmerged work.',
      inputSchema: {
        agentId: z.string().trim().min(1).describe('Owned agent session ID'),
        taskId: z.string().trim().min(1).describe('Owned task ID'),
        summary: z.string().optional().describe('Optional completion summary for reviewers'),
      },
    },
    wrap('complete_task', async ({ agentId, taskId, summary }) => {
      const agent = await agentRegistry.assertAgentOwnedBy(agentId, auth.developerId);
      credentialService.assertRepositoryAccess(auth, agent.repositoryId);

      const task = await taskRegistry.completeTask({
        taskId,
        agentId: agent.agentId,
        developerId: auth.developerId,
        description: summary,
      });

      const activeReservations = (
        await reservationService.listActiveReservations(task.repositoryId)
      ).filter((r) => r.taskId === task.taskId);

      return {
        task,
        reservationsPreserved: true,
        activeReservationCount: activeReservations.length,
        activeReservations: activeReservations.map(toPublicReservation),
      };
    }),
  );

  server.registerTool(
    'cancel_task',
    {
      title: 'Cancel Task',
      description:
        'Cancel an owned task, release its active editing leases, and optionally cancel its persistent file reservations.',
      inputSchema: {
        agentId: z.string().trim().min(1).describe('Owned agent session ID'),
        taskId: z.string().trim().min(1).describe('Owned task ID'),
        releaseReservations: z
          .boolean()
          .default(true)
          .describe('Whether to also cancel active file reservations owned by this task'),
      },
    },
    wrap('cancel_task', async ({ agentId, taskId, releaseReservations }) => {
      const agent = await agentRegistry.assertAgentOwnedBy(agentId, auth.developerId);
      credentialService.assertRepositoryAccess(auth, agent.repositoryId);

      const { task, internalOwnerToken } = await taskRegistry.cancelTask({
        taskId,
        agentId: agent.agentId,
        developerId: auth.developerId,
      });

      const [activeLocks, activeReservations] = await Promise.all([
        lockService.listActiveLocks(task.repositoryId),
        reservationService.listActiveReservations(task.repositoryId),
      ]);

      const releasedLockPaths: string[] = [];
      for (const lock of activeLocks) {
        if (lock.taskId === task.taskId) {
          await lockService.releaseLock({
            repositoryId: task.repositoryId,
            filePath: lock.filePath,
            ownerToken: internalOwnerToken,
            casePolicy: lock.casePolicy,
          });
          releasedLockPaths.push(lock.filePath);
        }
      }

      const cancelledReservationPaths: string[] = [];
      if (releaseReservations) {
        for (const res of activeReservations) {
          if (res.taskId === task.taskId) {
            await reservationService.cancelReservation({
              repositoryId: task.repositoryId,
              filePath: res.filePath,
              ownerToken: internalOwnerToken,
              casePolicy: res.casePolicy,
            });
            cancelledReservationPaths.push(res.filePath);
          }
        }
      }

      await agentRegistry.setCurrentTask(agent.agentId, auth.developerId, null);

      return {
        task,
        releasedLockPaths,
        cancelledReservationPaths,
      };
    }),
  );

  // =========================================================================
  // File Coordination Tools
  // =========================================================================

  server.registerTool(
    'reserve_files',
    {
      title: 'Reserve Files for Task',
      description:
        'Atomically create persistent task reservations for one or more repository-relative files. Reservations survive editing lease expiration and block other tasks until integrated, cancelled, or handed over.',
      inputSchema: {
        agentId: z.string().trim().min(1).describe('Owned agent session ID'),
        taskId: z.string().trim().min(1).describe('Owned active task ID'),
        filePaths: z
          .array(z.string().min(1))
          .min(1)
          .describe('Repository-relative file paths to reserve atomically'),
        casePolicy: pathCasePolicySchema.default('case-sensitive'),
      },
    },
    wrap('reserve_files', async ({ agentId, taskId, filePaths, casePolicy }) => {
      const agent = await agentRegistry.assertAgentOwnedBy(agentId, auth.developerId);
      credentialService.assertRepositoryAccess(auth, agent.repositoryId);
      const task = await taskRegistry.assertTaskOwnedBy({
        taskId,
        agentId: agent.agentId,
        developerId: auth.developerId,
      });

      if (task.status === 'cancelled') {
        throw new ForbiddenError('TASK_CANCELLED', 'Cannot reserve files for a cancelled task');
      }

      const result = await reservationService.reserveFiles({
        repositoryId: task.repositoryId,
        filePaths,
        agentId: agent.agentId,
        taskId: task.taskId,
        branch: task.branch,
        ownerToken: task.internalOwnerToken,
        casePolicy,
      });

      if (!result.reserved) {
        return {
          reserved: false,
          reservations: [],
          conflicts: result.conflicts,
        };
      }

      return {
        reserved: true,
        reservations: result.reservations.map(toPublicReservation),
        conflicts: [],
      };
    }),
  );

  server.registerTool(
    'acquire_file_locks',
    {
      title: 'Acquire File Editing Leases',
      description:
        'Atomically acquire short-lived editing leases for one or more files. All requested files succeed or fail together with zero partial locks. Returns fencing tokens for downstream validation.',
      inputSchema: {
        agentId: z.string().trim().min(1).describe('Owned agent session ID'),
        taskId: z.string().trim().min(1).describe('Owned active task ID'),
        filePaths: z
          .array(z.string().min(1))
          .min(1)
          .describe('Repository-relative file paths to lock atomically'),
        ttlMs: z.number().int().positive().optional().describe('Optional lease TTL override in ms'),
        expectedFencingToken: z.number().int().positive().optional(),
        casePolicy: pathCasePolicySchema.default('case-sensitive'),
      },
    },
    wrap(
      'acquire_file_locks',
      async ({ agentId, taskId, filePaths, ttlMs, expectedFencingToken, casePolicy }) => {
        const agent = await agentRegistry.assertAgentOwnedBy(agentId, auth.developerId);
        credentialService.assertRepositoryAccess(auth, agent.repositoryId);
        const task = await taskRegistry.assertTaskOwnedBy({
          taskId,
          agentId: agent.agentId,
          developerId: auth.developerId,
        });

        if (task.status === 'cancelled') {
          throw new ForbiddenError('TASK_CANCELLED', 'Cannot acquire locks for a cancelled task');
        }

        const result = await lockService.acquireLocks({
          repositoryId: task.repositoryId,
          filePaths,
          agentId: agent.agentId,
          taskId: task.taskId,
          branch: task.branch,
          ownerToken: task.internalOwnerToken,
          ttlMs,
          expectedFencingToken,
          casePolicy,
        });

        if (!result.acquired) {
          return {
            acquired: false,
            locks: [],
            conflicts: result.conflicts,
          };
        }

        return {
          acquired: true,
          locks: result.locks.map(toPublicLock),
          conflicts: [],
        };
      },
    ),
  );

  server.registerTool(
    'renew_file_locks',
    {
      title: 'Renew File Editing Leases',
      description:
        'Extend the TTL of active editing leases owned by the calling agent and task before they expire.',
      inputSchema: {
        agentId: z.string().trim().min(1).describe('Owned agent session ID'),
        taskId: z.string().trim().min(1).describe('Owned task ID'),
        filePaths: z
          .array(z.string().min(1))
          .min(1)
          .describe('Repository-relative file paths whose leases should be renewed'),
        ttlMs: z.number().int().positive().optional(),
        expectedFencingTokens: z
          .record(z.string(), z.number().int().positive())
          .optional()
          .describe('Optional map of filePath -> expected fencingToken'),
        casePolicy: pathCasePolicySchema.default('case-sensitive'),
      },
    },
    wrap(
      'renew_file_locks',
      async ({ agentId, taskId, filePaths, ttlMs, expectedFencingTokens, casePolicy }) => {
        const agent = await agentRegistry.assertAgentOwnedBy(agentId, auth.developerId);
        credentialService.assertRepositoryAccess(auth, agent.repositoryId);
        const task = await taskRegistry.assertTaskOwnedBy({
          taskId,
          agentId: agent.agentId,
          developerId: auth.developerId,
        });

        const normalizedPaths = normalizeRepoRelativePaths(filePaths, casePolicy);
        const renewed: PublicFileLock[] = [];

        for (const filePath of normalizedPaths) {
          const expectedToken = expectedFencingTokens?.[filePath];
          const updated = await lockService.renewLock({
            repositoryId: task.repositoryId,
            filePath,
            ownerToken: task.internalOwnerToken,
            ttlMs,
            expectedFencingToken: expectedToken,
            casePolicy,
          });
          renewed.push(toPublicLock(updated));
        }

        return { renewed };
      },
    ),
  );

  server.registerTool(
    'release_file_locks',
    {
      title: 'Release File Editing Leases',
      description:
        'Release active editing leases owned by the calling agent and task. Does not remove persistent task reservations.',
      inputSchema: {
        agentId: z.string().trim().min(1).describe('Owned agent session ID'),
        taskId: z.string().trim().min(1).describe('Owned task ID'),
        filePaths: z
          .array(z.string().min(1))
          .min(1)
          .describe('Repository-relative file paths to release'),
        casePolicy: pathCasePolicySchema.default('case-sensitive'),
      },
    },
    wrap('release_file_locks', async ({ agentId, taskId, filePaths, casePolicy }) => {
      const agent = await agentRegistry.assertAgentOwnedBy(agentId, auth.developerId);
      credentialService.assertRepositoryAccess(auth, agent.repositoryId);
      const task = await taskRegistry.assertTaskOwnedBy({
        taskId,
        agentId: agent.agentId,
        developerId: auth.developerId,
      });

      const normalizedPaths = normalizeRepoRelativePaths(filePaths, casePolicy);
      const released: PublicFileLock[] = [];

      for (const filePath of normalizedPaths) {
        const releasedLock = await lockService.releaseLock({
          repositoryId: task.repositoryId,
          filePath,
          ownerToken: task.internalOwnerToken,
          casePolicy,
        });
        released.push(toPublicLock(releasedLock));
      }

      return { released, reservationsPreserved: true };
    }),
  );

  server.registerTool(
    'check_file_access',
    {
      title: 'Check File Write Access',
      description:
        'Validate whether the calling agent and task currently hold a valid, non-expired editing lease, compatible reservation, and matching non-stale fencing token for a file before editing it.',
      inputSchema: {
        agentId: z.string().trim().min(1).describe('Owned agent session ID'),
        taskId: z.string().trim().min(1).describe('Owned task ID'),
        filePath: z.string().min(1).describe('Repository-relative file path to verify'),
        fencingToken: z
          .number()
          .int()
          .positive()
          .describe('Fencing token previously issued when the editing lease was acquired'),
        casePolicy: pathCasePolicySchema.default('case-sensitive'),
      },
    },
    wrap('check_file_access', async ({ agentId, taskId, filePath, fencingToken, casePolicy }) => {
      const agent = await agentRegistry.assertAgentOwnedBy(agentId, auth.developerId);
      credentialService.assertRepositoryAccess(auth, agent.repositoryId);
      const task = await taskRegistry.assertTaskOwnedBy({
        taskId,
        agentId: agent.agentId,
        developerId: auth.developerId,
      });

      const normalizedPath = normalizeRepoRelativePath(filePath, casePolicy);

      const [ownership, reservation] = await Promise.all([
        lockService.checkOwnership({
          repositoryId: task.repositoryId,
          filePath: normalizedPath,
          ownerToken: task.internalOwnerToken,
          expectedFencingToken: fencingToken,
          casePolicy,
        }),
        reservationService.getReservation({
          repositoryId: task.repositoryId,
          filePath: normalizedPath,
          casePolicy,
        }),
      ]);

      if (!ownership.isOwner || !ownership.lock) {
        return {
          allowed: false,
          repositoryId: task.repositoryId,
          filePath: normalizedPath,
          reason: ownership.reason ?? 'LOCK_NOT_FOUND',
        };
      }

      if (ownership.lock.fencingToken !== fencingToken) {
        return {
          allowed: false,
          repositoryId: task.repositoryId,
          filePath: normalizedPath,
          reason: 'STALE_FENCING_TOKEN',
          currentFencingToken: ownership.lock.fencingToken,
        };
      }

      if (
        reservation &&
        (reservation.state === 'active' || reservation.state === 'handover_pending') &&
        (reservation.taskId !== task.taskId || reservation.ownerToken !== task.internalOwnerToken)
      ) {
        return {
          allowed: false,
          repositoryId: task.repositoryId,
          filePath: normalizedPath,
          reason: 'FILE_RESERVED',
        };
      }

      return {
        allowed: true,
        repositoryId: task.repositoryId,
        filePath: normalizedPath,
        fencingToken: ownership.lock.fencingToken,
        expiresAt: ownership.lock.expiresAt,
        reservationState: reservation?.state ?? null,
      };
    }),
  );

  server.registerTool(
    'list_file_locks',
    {
      title: 'List Active File Locks',
      description: 'List all currently active editing leases in a repository.',
      inputSchema: {
        repositoryId: z.string().trim().min(1).describe('Repository identifier'),
      },
    },
    wrap('list_file_locks', async ({ repositoryId }) => {
      credentialService.assertRepositoryAccess(auth, repositoryId);
      const locks = await lockService.listActiveLocks(repositoryId);
      return { repositoryId, locks: locks.map(toPublicLock) };
    }),
  );

  server.registerTool(
    'list_file_reservations',
    {
      title: 'List Active File Reservations',
      description: 'List all persistent file reservations in a repository.',
      inputSchema: {
        repositoryId: z.string().trim().min(1).describe('Repository identifier'),
      },
    },
    wrap('list_file_reservations', async ({ repositoryId }) => {
      credentialService.assertRepositoryAccess(auth, repositoryId);
      const reservations = await reservationService.listActiveReservations(repositoryId);
      return { repositoryId, reservations: reservations.map(toPublicReservation) };
    }),
  );

  server.registerTool(
    'check_conflicts',
    {
      title: 'Check File Conflicts',
      description:
        'Perform a read-only check to see if any requested file paths are currently locked or reserved by other agents or tasks.',
      inputSchema: {
        repositoryId: z.string().trim().min(1).describe('Repository identifier'),
        filePaths: z
          .array(z.string().min(1))
          .min(1)
          .describe('Repository-relative file paths to inspect'),
        agentId: z.string().trim().min(1).optional(),
        taskId: z.string().trim().min(1).optional(),
        casePolicy: pathCasePolicySchema.default('case-sensitive'),
      },
    },
    wrap('check_conflicts', async ({ repositoryId, filePaths, agentId, taskId, casePolicy }) => {
      credentialService.assertRepositoryAccess(auth, repositoryId);

      let ownerToken: string | undefined;
      let resolvedAgentId = agentId ?? auth.developerId;
      let resolvedTaskId = taskId ?? 'conflict-check';
      let branch = 'unknown';

      if (agentId && taskId) {
        const agent = await agentRegistry.assertAgentOwnedBy(agentId, auth.developerId);
        const task = await taskRegistry.assertTaskOwnedBy({
          taskId,
          agentId: agent.agentId,
          developerId: auth.developerId,
        });
        ownerToken = task.internalOwnerToken;
        resolvedAgentId = agent.agentId;
        resolvedTaskId = task.taskId;
        branch = task.branch;
      }

      const conflicts = await lockService.detectConflicts({
        repositoryId,
        filePaths,
        agentId: resolvedAgentId,
        taskId: resolvedTaskId,
        branch,
        ownerToken,
        casePolicy,
      });

      return {
        repositoryId,
        hasConflicts: conflicts.length > 0,
        conflicts,
      };
    }),
  );

  return server;
}
