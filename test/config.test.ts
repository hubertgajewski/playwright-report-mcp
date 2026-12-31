import { formatStartupBanner, loadConfig, parseAllowedDirs } from '../src/config.js';
import { resolve } from 'path';
import { describe, expect, it } from 'vitest';

describe('parseAllowedDirs — startup resolution', () => {
  it('defaults to a single "." entry when env is unset', () => {
    expect(parseAllowedDirs(undefined, '/home/alice/proj')).toEqual([resolve('/home/alice/proj')]);
  });

  it('defaults to a single "." entry when env is the empty string', () => {
    expect(parseAllowedDirs('', '/home/alice/proj')).toEqual([resolve('/home/alice/proj')]);
  });

  // Acceptance criterion: relative entries resolve against launchCwd so a
  // committed .mcp.json works across contributors without baking absolute paths.
  it('resolves relative entries against launchCwd — contributor A', () => {
    expect(parseAllowedDirs('..', '/Users/alice/code/my-app')).toEqual([
      resolve('/Users/alice/code'),
    ]);
  });

  it('resolves relative entries against launchCwd — contributor B', () => {
    expect(parseAllowedDirs('..', '/home/bob/src/my-app')).toEqual([resolve('/home/bob/src')]);
  });

  it('keeps absolute entries independent of launchCwd', () => {
    expect(parseAllowedDirs('/etc', '/home/alice/proj')).toEqual([resolve('/etc')]);
  });

  it('splits multiple entries on path.delimiter', () => {
    const sep = process.platform === 'win32' ? ';' : ':';
    expect(parseAllowedDirs(`.${sep}..`, '/home/alice/proj')).toEqual([
      resolve('/home/alice/proj'),
      resolve('/home/alice'),
    ]);
  });
});

describe('formatStartupBanner — AC7 startup log', () => {
  // Acceptance criterion: when PW_ALLOWED_DIRS is unset, the server surfaces
  // "default — authorizing only launchCwd" so operators know what is allowed.
  it('annotates the default case when PW_ALLOWED_DIRS is unset', () => {
    const banner = formatStartupBanner('/some/launch/dir', ['/some/launch/dir'], undefined);
    expect(banner).toContain('launchCwd=/some/launch/dir');
    expect(banner).toContain('PW_ALLOWED_DIRS=/some/launch/dir');
    expect(banner).toContain('default — authorizing only launchCwd');
  });

  it('annotates the default case when PW_ALLOWED_DIRS is the empty string', () => {
    const banner = formatStartupBanner('/x', ['/x'], '');
    expect(banner).toContain('default — authorizing only launchCwd');
  });

  it('omits the default annotation when the env var is set', () => {
    const banner = formatStartupBanner('/x', ['/x', '/y'], '..');
    expect(banner).toContain('PW_ALLOWED_DIRS=/x, /y');
    expect(banner).not.toContain('default — authorizing only launchCwd');
  });

  it('terminates with a newline so it does not run into subsequent log lines', () => {
    const banner = formatStartupBanner('/x', ['/x'], undefined);
    expect(banner.endsWith('\n')).toBe(true);
  });

  it('annotates PW_ALLOWED_ENV as disabled when no keys are configured', () => {
    const banner = formatStartupBanner('/x', ['/x'], undefined, []);
    expect(banner).toContain('PW_ALLOWED_ENV=(disabled)');
  });

  it('lists configured PW_ALLOWED_ENV keys', () => {
    const banner = formatStartupBanner('/x', ['/x'], '..', ['ENV', 'BASE_URL']);
    expect(banner).toContain('PW_ALLOWED_ENV=ENV, BASE_URL');
    expect(banner).not.toContain('PW_ALLOWED_ENV=(disabled)');
  });
});

describe('loadConfig — PW_ALLOWED_ENV', () => {
  it('defaults allowedEnv to an empty list when unset', () => {
    expect(loadConfig({}, '/tmp').allowedEnv).toEqual([]);
  });

  it('defaults allowedEnv to an empty list when empty', () => {
    expect(loadConfig({ PW_ALLOWED_ENV: '' }, '/tmp').allowedEnv).toEqual([]);
  });

  it('parses comma-separated keys at startup', () => {
    expect(loadConfig({ PW_ALLOWED_ENV: 'ENV,TEST_ENV,BASE_URL' }, '/tmp').allowedEnv).toEqual([
      'ENV',
      'TEST_ENV',
      'BASE_URL',
    ]);
  });
});
