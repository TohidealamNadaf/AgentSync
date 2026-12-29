import { describe, expect, it } from 'vitest';
import {
  normalizeRepoRelativePath,
  normalizeRepoRelativePaths,
} from '../src/domain/locking/path-normalizer.js';
import { InvalidPathError } from '../src/errors/lock-errors.js';

describe('Path normalization', () => {
  it('normalizes Windows and Linux equivalent paths to the same canonical identity', () => {
    const winPath = '.\\src\\domain\\..\\domain\\locking\\\\lock.ts';
    const linuxPath = './src/domain/locking/lock.ts';
    const redundantPath = 'src///domain/./locking/lock.ts';

    const expected = 'src/domain/locking/lock.ts';
    expect(normalizeRepoRelativePath(winPath)).toBe(expected);
    expect(normalizeRepoRelativePath(linuxPath)).toBe(expected);
    expect(normalizeRepoRelativePath(redundantPath)).toBe(expected);
  });

  it('respects explicit repository case-sensitivity policy', () => {
    expect(normalizeRepoRelativePath('src/App/Main.ts', 'case-sensitive')).toBe('src/App/Main.ts');
    expect(normalizeRepoRelativePath('src\\app\\main.ts', 'case-sensitive')).toBe('src/app/main.ts');

    expect(normalizeRepoRelativePath('src/App/Main.ts', 'case-insensitive')).toBe(
      'src/app/main.ts',
    );
    expect(normalizeRepoRelativePath('SRC\\APP\\MAIN.TS', 'case-insensitive')).toBe(
      'src/app/main.ts',
    );
  });

  it('deduplicates and deterministically sorts multi-file path lists', () => {
    const result = normalizeRepoRelativePaths(
      ['src\\b.ts', 'src/a.ts', './src/b.ts'],
      'case-sensitive',
    );
    expect(result).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['POSIX absolute path', '/etc/passwd'],
    ['Windows root-relative path', '\\Windows\\System32\\cmd.exe'],
    ['Windows drive path (backslash)', 'C:\\repo\\src\\index.ts'],
    ['Windows drive path (forward slash)', 'c:/repo/src/index.ts'],
    ['Windows drive-relative path', 'D:src/index.ts'],
    ['UNC backslash path', '\\\\server\\share\\file.ts'],
    ['UNC forward-slash path', '//server/share/file.ts'],
    ['direct parent traversal', '../secret.env'],
    ['nested parent traversal outside repo', 'src/../../secret.env'],
    ['repository root dot', '.'],
    ['dot-slash root', './'],
    ['null byte injection', 'src/index.ts\0.txt'],
    ['embedded Windows alternate data stream colon', 'src/file.ts:Zone.Identifier'],
  ])('rejects invalid path: %s (%s)', (_label, invalidPath) => {
    expect(() => normalizeRepoRelativePath(invalidPath)).toThrow(InvalidPathError);
    try {
      normalizeRepoRelativePath(invalidPath);
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidPathError);
      expect((error as InvalidPathError).code).toBe('INVALID_PATH');
    }
  });
});
