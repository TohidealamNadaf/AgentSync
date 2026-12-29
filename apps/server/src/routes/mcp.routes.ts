import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { Router, type Response } from 'express';
import type { AgentRegistryService } from '../domain/agents/agent-registry.service.js';
import type { CredentialService } from '../domain/auth/credential.service.js';
import type {
  DistributedLockService,
  TaskReservationService,
} from '../domain/locking/index.js';
import type { TaskRegistryService } from '../domain/tasks/task-registry.service.js';
import type { AppLogger } from '../infrastructure/logger.js';
import {
  createMcpSecurityMiddleware,
  type AuthenticatedRequest,
} from '../middleware/mcp-security.js';
import { createAgentSyncMcpServer } from '../mcp/mcp-server.js';

export interface CreateMcpRouterOptions {
  logger: AppLogger;
  credentialService: CredentialService;
  agentRegistry: AgentRegistryService;
  taskRegistry: TaskRegistryService;
  lockService: DistributedLockService;
  reservationService: TaskReservationService;
  defaultLeaseTtlMs: number;
  renewIntervalMs: number;
  maxBodySize: string;
  allowedHosts: string[];
  allowedOrigins: string[];
  requireHttps: boolean;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
}

export function createMcpRouter(options: CreateMcpRouterOptions): Router {
  const router = Router();
  const logger = options.logger.child({ component: 'mcp-http' });

  const securityMiddleware = createMcpSecurityMiddleware({
    credentialService: options.credentialService,
    logger: options.logger,
    allowedHosts: options.allowedHosts,
    allowedOrigins: options.allowedOrigins,
    requireHttps: options.requireHttps,
    rateLimitWindowMs: options.rateLimitWindowMs,
    rateLimitMaxRequests: options.rateLimitMaxRequests,
  });

  router.use('/mcp', ...securityMiddleware);

  router.post(
    '/mcp',
    express.json({ limit: options.maxBodySize }),
    async (req: AuthenticatedRequest, res: Response) => {
      if (!req.developerAuth) {
        res.status(401).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Unauthorized' },
          id: null,
        });
        return;
      }

      const mcpServer = createAgentSyncMcpServer({
        auth: req.developerAuth,
        logger: options.logger,
        credentialService: options.credentialService,
        agentRegistry: options.agentRegistry,
        taskRegistry: options.taskRegistry,
        lockService: options.lockService,
        reservationService: options.reservationService,
        defaultLeaseTtlMs: options.defaultLeaseTtlMs,
        renewIntervalMs: options.renewIntervalMs,
      });

      // Stateless Streamable HTTP transport (no server-side session state).
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });

      res.on('close', () => {
        void transport.close();
        void mcpServer.close();
      });

      try {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        logger.error({ err: error, developerId: req.developerAuth.developerId }, 'MCP request error');
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: null,
          });
        }
      }
    },
  );

  // Stateless Streamable HTTP servers reject GET/DELETE SSE/session teardown with 405.
  router.get('/mcp', (_req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed on stateless MCP endpoint' },
      id: null,
    });
  });

  router.delete('/mcp', (_req, res) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed on stateless MCP endpoint' },
      id: null,
    });
  });

  return router;
}
