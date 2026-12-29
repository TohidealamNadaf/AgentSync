import crypto from 'node:crypto';

export const DEFAULT_REDIS_KEY_PREFIX = 'agentsync';

export interface LockKeyBuilder {
  readonly prefix: string;
  fencingSequenceKey(): string;
  activeLocksIndexKey(): string;
  repoLocksIndexKey(repositoryId: string): string;
  activeReservationsIndexKey(): string;
  repoReservationsIndexKey(repositoryId: string): string;
  lockMember(repositoryId: string, normalizedPath: string): string;
  lockKey(repositoryId: string, normalizedPath: string): string;
  lockKeyFromMember(member: string): string;
  reservationKey(repositoryId: string, normalizedPath: string): string;
  reservationKeyFromMember(member: string): string;
  fileFencingMetaKey(repositoryId: string, normalizedPath: string): string;
}

export function encodeRepositoryId(repositoryId: string): string {
  return encodeURIComponent(repositoryId.trim());
}

export function createLockKeyBuilder(prefix = DEFAULT_REDIS_KEY_PREFIX): LockKeyBuilder {
  const cleanPrefix = prefix.replace(/:+$/, '');

  const lockMember = (repositoryId: string, normalizedPath: string): string =>
    `${encodeRepositoryId(repositoryId)}:${normalizedPath}`;

  return {
    prefix: cleanPrefix,
    fencingSequenceKey: () => `${cleanPrefix}:fencing:seq`,
    activeLocksIndexKey: () => `${cleanPrefix}:locks:active`,
    repoLocksIndexKey: (repositoryId: string) =>
      `${cleanPrefix}:locks:repo:${encodeRepositoryId(repositoryId)}`,
    activeReservationsIndexKey: () => `${cleanPrefix}:reservations:active`,
    repoReservationsIndexKey: (repositoryId: string) =>
      `${cleanPrefix}:reservations:repo:${encodeRepositoryId(repositoryId)}`,
    lockMember,
    lockKey: (repositoryId: string, normalizedPath: string) =>
      `${cleanPrefix}:lock:${lockMember(repositoryId, normalizedPath)}`,
    lockKeyFromMember: (member: string) => `${cleanPrefix}:lock:${member}`,
    reservationKey: (repositoryId: string, normalizedPath: string) =>
      `${cleanPrefix}:reservation:${lockMember(repositoryId, normalizedPath)}`,
    reservationKeyFromMember: (member: string) => `${cleanPrefix}:reservation:${member}`,
    fileFencingMetaKey: (repositoryId: string, normalizedPath: string) =>
      `${cleanPrefix}:fencing:file:${lockMember(repositoryId, normalizedPath)}`,
  };
}

/**
 * Generates a cryptographically strong, unpredictable ownership token (256 bits of entropy).
 */
export function generateOwnerToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Generates a unique reservation identifier.
 */
export function generateReservationId(): string {
  return `res_${crypto.randomUUID()}`;
}

/**
 * Hashes an ownership token with SHA-256 so expired-lease ownership checks can
 * recognize prior owners without persisting or logging raw ownership tokens.
 */
export function hashOwnerToken(ownerToken: string): string {
  return crypto.createHash('sha256').update(ownerToken).digest('hex');
}
