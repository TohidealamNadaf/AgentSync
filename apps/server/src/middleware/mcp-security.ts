import type { AuthenticatedDeveloper } from '@agentsync/shared';
import type { Request, RequestHandler } from 'express';
import type { CredentialService } from '../domain/auth/credential.service.js';
import {
  ForbiddenError,
  RateLimitExceededError,
  UnauthorizedError,
} from '../errors/auth-errors.js';
import type { AppLogger } from '../infrastructure/logger.js';

export interface AuthenticatedRequest extends Request {
  developerAuth?: AuthenticatedDeveloper;
}

export interface CreateMcpSecurityOptions {
  credentialService: CredentialService;
  logger: AppLogger;
  allowedHosts: string[];
  allowedOrigins: string[];
  requireHttps: boolean;
  rateLimitWindowMs: number;
  rateLimitMaxRequests: number;
}

interface RateBucket {
  count: number;
  resetAtMs: number;
}

function extractHostname(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const closingIdx = trimmed.indexOf(']');
    if (closingIdx > 1) {
      return trimmed.slice(1, closingIdx);
    }
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
}

function isLocalhostOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '::1')
    );
  } catch {
    return false;
  }
}

export function createMcpSecurityMiddleware(options: CreateMcpSecurityOptions): RequestHandler[] {
  const allowedHostSet = new Set(
    options.allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean),
  );
  const allowedOriginSet = new Set(
    options.allowedOrigins.map((o) => o.trim().toLowerCase()).filter(Boolean),
  );
  const rateBuckets = new Map<string, RateBucket>();
  const logger = options.logger.child({ component: 'mcp-security' });

  const transportGuard: RequestHandler = (req, _res, next) => {
    // 1. Optional HTTPS enforcement for remote deployments
    if (options.requireHttps) {
      const forwardedProto = req.header('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
      if (!req.secure && forwardedProto !== 'https') {
        next(new ForbiddenError('HTTPS_REQUIRED', 'HTTPS is required for MCP connections'));
        return;
      }
    }

    // 2. Host header validation (DNS rebinding protection per MCP Streamable HTTP spec)
    const hostHeader = req.header('host');
    if (!hostHeader) {
      next(new ForbiddenError('INVALID_HOST', 'Missing Host header'));
      return;
    }

    const hostname = extractHostname(hostHeader);
    if (!allowedHostSet.has(hostname)) {
      logger.warn({ hostname }, 'Rejected MCP request with disallowed Host header');
      next(new ForbiddenError('INVALID_HOST', `Host "${hostname}" is not allowed`));
      return;
    }

    // 3. Origin header validation (when provided by browser/web-based clients)
    const originHeader = req.header('origin');
    if (originHeader) {
      const normalizedOrigin = originHeader.trim().toLowerCase();
      const originAllowed =
        allowedOriginSet.size > 0
          ? allowedOriginSet.has(normalizedOrigin)
          : isLocalhostOrigin(normalizedOrigin);

      if (!originAllowed) {
        logger.warn({ origin: originHeader }, 'Rejected MCP request with disallowed Origin header');
        next(new ForbiddenError('INVALID_ORIGIN', 'Origin header is not allowed'));
        return;
      }
    }

    next();
  };

  const bearerAuth: RequestHandler = async (req: AuthenticatedRequest, res, next) => {
    const authHeader = req.header('authorization');
    if (!authHeader) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="AgentSync MCP"');
      next(new UnauthorizedError('Missing Authorization Bearer token'));
      return;
    }

    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!match || !match[1]) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="AgentSync MCP"');
      next(new UnauthorizedError('Malformed Authorization header; expected Bearer token'));
      return;
    }

    try {
      const developer = await options.credentialService.authenticateToken(match[1]);
      if (!developer) {
        res.setHeader('WWW-Authenticate', 'Bearer realm="AgentSync MCP"');
        next(new UnauthorizedError('Invalid or revoked Bearer token'));
        return;
      }

      req.developerAuth = developer;
      next();
    } catch (error) {
      next(error);
    }
  };

  const rateLimiter: RequestHandler = (req: AuthenticatedRequest, res, next) => {
    const key = req.developerAuth?.credentialId ?? req.ip ?? 'unknown';
    const now = Date.now();
    const existing = rateBuckets.get(key);

    if (!existing || now >= existing.resetAtMs) {
      rateBuckets.set(key, {
        count: 1,
        resetAtMs: now + options.rateLimitWindowMs,
      });
      next();
      return;
    }

    if (existing.count >= options.rateLimitMaxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAtMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      next(new RateLimitExceededError(retryAfterSeconds));
      return;
    }

    existing.count += 1;
    next();
  };

  return [transportGuard, bearerAuth, rateLimiter];
}
