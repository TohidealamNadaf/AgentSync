import type { PathCasePolicy } from '@agentsync/shared';
import { InvalidPathError } from '../../errors/lock-errors.js';

const WINDOWS_DRIVE_PREFIX = /^[a-zA-Z]:/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;

/**
 * Normalizes a Windows or Linux repository-relative file path into a canonical
 * POSIX-style relative path suitable for cross-platform lock identity.
 */
export function normalizeRepoRelativePath(
  rawPath: string,
  casePolicy: PathCasePolicy = 'case-sensitive',
): string {
  if (typeof rawPath !== 'string') {
    throw new InvalidPathError(String(rawPath), 'path must be a string');
  }

  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    throw new InvalidPathError(rawPath, 'path cannot be empty');
  }

  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new InvalidPathError(rawPath, 'path contains control or null characters');
  }

  // Reject UNC paths (\\server\share or //server/share)
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new InvalidPathError(rawPath, 'UNC paths are not allowed');
  }

  // Reject Windows drive-letter paths (C:\..., C:/..., c:relative)
  if (WINDOWS_DRIVE_PREFIX.test(trimmed)) {
    throw new InvalidPathError(rawPath, 'Windows drive-letter paths are not allowed');
  }

  // Convert backslashes to forward slashes
  const slashNormalized = trimmed.replace(/\\/g, '/');

  // Reject leading slash (POSIX absolute or Windows root-relative)
  if (slashNormalized.startsWith('/')) {
    throw new InvalidPathError(rawPath, 'absolute paths are not allowed');
  }

  const rawSegments = slashNormalized.split('/');
  const resolvedSegments: string[] = [];

  for (const segment of rawSegments) {
    if (segment === '' || segment === '.') {
      continue;
    }

    if (segment === '..') {
      if (resolvedSegments.length === 0) {
        throw new InvalidPathError(rawPath, 'path traversal outside the repository is not allowed');
      }
      resolvedSegments.pop();
      continue;
    }

    // Reject Windows-style drive/stream colons embedded inside a segment
    if (segment.includes(':')) {
      throw new InvalidPathError(rawPath, 'colon characters are not allowed in repository paths');
    }

    resolvedSegments.push(segment);
  }

  if (resolvedSegments.length === 0) {
    throw new InvalidPathError(rawPath, 'path resolves to repository root instead of a file');
  }

  const canonical = resolvedSegments.join('/');
  return casePolicy === 'case-insensitive' ? canonical.toLowerCase() : canonical;
}

/**
 * Normalizes and deduplicates a list of repository-relative paths, returning them
 * in deterministic lexicographical order to keep multi-file lock key ordering stable.
 */
export function normalizeRepoRelativePaths(
  rawPaths: readonly string[],
  casePolicy: PathCasePolicy = 'case-sensitive',
): string[] {
  if (rawPaths.length === 0) {
    throw new InvalidPathError('', 'at least one file path is required');
  }

  const unique = new Set<string>();
  for (const rawPath of rawPaths) {
    unique.add(normalizeRepoRelativePath(rawPath, casePolicy));
  }

  return Array.from(unique).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
