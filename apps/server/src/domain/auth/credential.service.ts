import crypto from 'node:crypto';
import {
  authenticatedDeveloperSchema,
  developerCredentialSchema,
  publicDeveloperCredentialSchema,
  type AuthenticatedDeveloper,
  type DeveloperCredential,
  type PublicDeveloperCredential,
} from '@agentsync/shared';
import { ForbiddenError } from '../../errors/auth-errors.js';
import { RedisUnavailableError } from '../../errors/lock-errors.js';
import type { AppLogger } from '../../infrastructure/logger.js';
import type { RedisService } from '../../infrastructure/redis.js';
import { DEFAULT_REDIS_KEY_PREFIX } from '../locking/redis-keys.js';

export interface IssueCredentialInput {
  developerId: string;
  label: string;
  allowedRepositories: string[];
}

export interface IssuedCredentialResult {
  credential: PublicDeveloperCredential;
  /** Returned ONCE at issuance; never persisted in plaintext or logged. */
  token: string;
}

export interface CreateCredentialServiceOptions {
  redis: RedisService;
  logger: AppLogger;
  keyPrefix?: string;
}

export interface CredentialService {
  issueCredential(input: IssueCredentialInput): Promise<IssuedCredentialResult>;
  revokeCredential(credentialId: string): Promise<PublicDeveloperCredential | null>;
  listCredentials(): Promise<PublicDeveloperCredential[]>;
  authenticateToken(rawToken: string): Promise<AuthenticatedDeveloper | null>;
  assertRepositoryAccess(auth: AuthenticatedDeveloper, repositoryId: string): void;
}

function hashCredentialToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

function generateDeveloperToken(): string {
  return `ags_${crypto.randomBytes(32).toString('base64url')}`;
}

function toPublicCredential(cred: DeveloperCredential): PublicDeveloperCredential {
  return publicDeveloperCredentialSchema.parse({
    credentialId: cred.credentialId,
    developerId: cred.developerId,
    label: cred.label,
    tokenPrefix: cred.tokenPrefix,
    allowedRepositories: cred.allowedRepositories,
    status: cred.status,
    createdAt: cred.createdAt,
    revokedAt: cred.revokedAt ?? null,
  });
}

export function createCredentialService(
  options: CreateCredentialServiceOptions,
): CredentialService {
  const { redis } = options;
  const prefix = (options.keyPrefix ?? DEFAULT_REDIS_KEY_PREFIX).replace(/:+$/, '');
  const logger = options.logger.child({ component: 'credential-service' });

  const credKey = (credentialId: string) => `${prefix}:auth:cred:${credentialId}`;
  const hashKey = (tokenHash: string) => `${prefix}:auth:hash:${tokenHash}`;
  const indexKey = () => `${prefix}:auth:index`;

  const assertRedisReady = (): void => {
    if (!redis.isReady()) {
      throw new RedisUnavailableError('Redis unavailable during authentication');
    }
  };

  const issueCredential = async (input: IssueCredentialInput): Promise<IssuedCredentialResult> => {
    assertRedisReady();

    const allowedRepositories = Array.from(
      new Set(input.allowedRepositories.map((repo) => repo.trim()).filter(Boolean)),
    );
    if (allowedRepositories.length === 0) {
      throw new Error('At least one allowed repository must be specified');
    }

    const rawToken = generateDeveloperToken();
    const tokenHash = hashCredentialToken(rawToken);
    const nowIso = new Date().toISOString();

    const record: DeveloperCredential = developerCredentialSchema.parse({
      credentialId: `cred_${crypto.randomUUID()}`,
      developerId: input.developerId.trim(),
      label: input.label.trim(),
      tokenHash,
      tokenPrefix: rawToken.slice(0, 12),
      allowedRepositories,
      status: 'active',
      createdAt: nowIso,
      revokedAt: null,
    });

    try {
      const client = redis.getClient();
      const pipeline = client.multi();
      pipeline.set(credKey(record.credentialId), JSON.stringify(record));
      pipeline.set(hashKey(tokenHash), record.credentialId);
      pipeline.sadd(indexKey(), record.credentialId);
      await pipeline.exec();

      logger.info(
        {
          credentialId: record.credentialId,
          developerId: record.developerId,
          allowedRepositories: record.allowedRepositories,
        },
        'Issued developer credential',
      );

      return {
        credential: toPublicCredential(record),
        token: rawToken,
      };
    } catch (error) {
      logger.error({ err: error }, 'Failed to issue credential in Redis');
      throw new RedisUnavailableError('Redis unavailable while issuing credential', error);
    }
  };

  const revokeCredential = async (
    credentialId: string,
  ): Promise<PublicDeveloperCredential | null> => {
    assertRedisReady();

    try {
      const client = redis.getClient();
      const raw = await client.get(credKey(credentialId));
      if (!raw) {
        return null;
      }

      const existing = developerCredentialSchema.parse(JSON.parse(raw));
      const updated: DeveloperCredential = {
        ...existing,
        status: 'revoked',
        revokedAt: new Date().toISOString(),
      };

      const pipeline = client.multi();
      pipeline.set(credKey(credentialId), JSON.stringify(updated));
      pipeline.del(hashKey(existing.tokenHash));
      await pipeline.exec();

      logger.info(
        { credentialId: updated.credentialId, developerId: updated.developerId },
        'Revoked developer credential',
      );

      return toPublicCredential(updated);
    } catch (error) {
      logger.error({ err: error, credentialId }, 'Failed to revoke credential in Redis');
      throw new RedisUnavailableError('Redis unavailable while revoking credential', error);
    }
  };

  const listCredentials = async (): Promise<PublicDeveloperCredential[]> => {
    assertRedisReady();

    try {
      const client = redis.getClient();
      const ids = await client.smembers(indexKey());
      if (ids.length === 0) {
        return [];
      }

      const values = await client.mget(...ids.map((id) => credKey(id)));
      const result: PublicDeveloperCredential[] = [];
      for (const raw of values) {
        if (!raw) continue;
        result.push(toPublicCredential(developerCredentialSchema.parse(JSON.parse(raw))));
      }
      return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    } catch (error) {
      logger.error({ err: error }, 'Failed to list credentials from Redis');
      throw new RedisUnavailableError('Redis unavailable while listing credentials', error);
    }
  };

  const authenticateToken = async (rawToken: string): Promise<AuthenticatedDeveloper | null> => {
    assertRedisReady();

    const trimmed = rawToken.trim();
    if (trimmed.length < 16) {
      return null;
    }

    const tokenHash = hashCredentialToken(trimmed);

    try {
      const client = redis.getClient();
      const credentialId = await client.get(hashKey(tokenHash));
      if (!credentialId) {
        return null;
      }

      const raw = await client.get(credKey(credentialId));
      if (!raw) {
        return null;
      }

      const record = developerCredentialSchema.parse(JSON.parse(raw));
      if (record.status !== 'active') {
        return null;
      }

      // Constant-time hash verification defense-in-depth
      const expectedBuf = Buffer.from(record.tokenHash, 'hex');
      const actualBuf = Buffer.from(tokenHash, 'hex');
      if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
        return null;
      }

      return authenticatedDeveloperSchema.parse({
        credentialId: record.credentialId,
        developerId: record.developerId,
        label: record.label,
        allowedRepositories: record.allowedRepositories,
      });
    } catch (error) {
      logger.error({ err: error }, 'Failed to authenticate bearer token against Redis');
      throw new RedisUnavailableError('Redis unavailable during token verification', error);
    }
  };

  const assertRepositoryAccess = (auth: AuthenticatedDeveloper, repositoryId: string): void => {
    const normalizedRepo = repositoryId.trim();
    const allowed =
      auth.allowedRepositories.includes('*') || auth.allowedRepositories.includes(normalizedRepo);

    if (!allowed) {
      throw new ForbiddenError(
        'REPOSITORY_ACCESS_DENIED',
        `Developer "${auth.developerId}" is not authorized to access repository "${normalizedRepo}"`,
        { repositoryId: normalizedRepo },
      );
    }
  };

  return {
    issueCredential,
    revokeCredential,
    listCredentials,
    authenticateToken,
    assertRepositoryAccess,
  };
}
