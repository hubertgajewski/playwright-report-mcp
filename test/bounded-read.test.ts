import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, describe, expect, it } from 'vitest';
import { readUpTo } from '../src/bounded-read.js';

describe('readUpTo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pw-report-mcp-bounded-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  function readFile(content: string, limit: number): Buffer | null {
    const path = join(dir, 'file.txt');
    writeFileSync(path, content);
    const fd = openSync(path, 'r');
    try {
      return readUpTo(fd, limit);
    } finally {
      closeSync(fd);
    }
  }

  it('returns the whole file when it is under the limit', () => {
    expect(readFile('abc', 10)?.toString()).toBe('abc');
  });

  it('returns the whole file when it is exactly the limit', () => {
    expect(readFile('0123456789', 10)?.toString()).toBe('0123456789');
  });

  it('returns null when the file is one byte over the limit', () => {
    expect(readFile('0123456789X', 10)).toBeNull();
  });

  it('returns an empty buffer for an empty file', () => {
    expect(readFile('', 10)?.length).toBe(0);
  });
});
