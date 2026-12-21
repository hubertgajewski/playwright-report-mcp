import { readSync } from 'fs';

/**
 * Read an open file from the start, stopping after `limit + 1` bytes. Returns
 * null when the file holds more than `limit` bytes, so a file that grew after
 * its size was checked can never be read in full.
 */
export function readUpTo(fd: number, limit: number): Buffer | null {
  const buffer = Buffer.alloc(limit + 1);
  let total = 0;
  while (total < buffer.length) {
    const bytesRead = readSync(fd, buffer, total, buffer.length - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total > limit ? null : buffer.subarray(0, total);
}
