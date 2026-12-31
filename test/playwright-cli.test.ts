import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, dirname, join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  exactFileFilter,
  findPlaywrightCli,
  windowsFileFilter,
  playwrightEnv,
} from '../src/playwright-cli.js';

describe('findPlaywrightCli', () => {
  let root: string;
  const install = (dir: string, pkg: string) => {
    const cli = join(root, dir, 'node_modules', pkg, 'cli.js');
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, '');
    return cli;
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'pw-report-mcp-cli-'));
    for (const dir of ['mono/a/tests', 'mono/b', 'library', 'none']) {
      mkdirSync(join(root, dir), { recursive: true });
    }
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('uses the nearest installation in the folder or its parents', () => {
    const shared = install('mono', '@playwright/test');
    const own = install('mono/b', 'playwright');

    expect(findPlaywrightCli(join(root, 'mono'))).toBe(shared);
    expect(findPlaywrightCli(join(root, 'mono', 'a', 'tests'))).toBe(shared);
    expect(findPlaywrightCli(join(root, 'mono', 'b'))).toBe(own);
  });

  it('prefers @playwright/test over playwright in the same folder', () => {
    const library = install('library', 'playwright');
    expect(findPlaywrightCli(join(root, 'library'))).toBe(library);

    const testRunner = install('library', '@playwright/test');
    expect(findPlaywrightCli(join(root, 'library'))).toBe(testRunner);
  });

  it('returns null without an installation', () => {
    expect(findPlaywrightCli(join(root, 'none'))).toBeNull();
  });
});

describe('playwrightEnv', () => {
  const dir = join(tmpdir(), 'mono', 'a');
  const bins = [join(dir, 'node_modules', '.bin'), join(dirname(dir), 'node_modules', '.bin')];

  it.each(['PATH', 'Path'])('puts package executables first on %s', (key) => {
    const env = playwrightEnv({ [key]: 'original', OTHER: 'kept' }, dir);

    expect(Object.keys(env).sort()).toEqual(['INIT_CWD', 'OTHER', key].sort());
    const entries = env[key]!.split(delimiter);
    expect(entries.slice(0, 2)).toEqual(bins);
    expect(entries.at(-1)).toBe('original');
  });

  it('replaces an inherited INIT_CWD with the project folder', () => {
    expect(playwrightEnv({ INIT_CWD: '/launch/folder' }, dir).INIT_CWD).toBe(dir);
  });

  it('adds PATH when the environment has none', () => {
    expect(playwrightEnv({}, dir).PATH!.split(delimiter).slice(0, 2)).toEqual(bins);
  });
});

describe('exactFileFilter', () => {
  it.each(['D:\\a\\my proj\\tests\\cart.spec.ts', '/c++/[id] (new)/cart.spec.ts'])(
    'matches only %s',
    (path) => {
      const filter = new RegExp(exactFileFilter(path), 'i');
      expect(filter.test(path)).toBe(true);
      expect(filter.test(`${path}x`)).toBe(false);
      expect(filter.test(`/prefix${path}`)).toBe(false);
      expect(filter.test(path.replace('.spec', '-spec'))).toBe(false);
    }
  );
});

describe('windowsFileFilter', () => {
  const PATH = 'D:\\a\\my proj\\users\\cart.spec.ts';

  it.each([
    'users/cart',
    '/users\\/cart\\.spec\\.ts$',
    '^D:/a/my proj/users/cart\\.spec\\.ts$',
    'my proj[/]users',
    'my proj[\\\\/]users',
    'cart.spec.ts',
  ])('matches the native path with %s', (filter) => {
    expect(PATH).toMatch(new RegExp(windowsFileFilter(filter), 'i'));
    // Playwright also matches file URLs, so forward slashes must keep working.
    expect(PATH.replaceAll('\\', '/')).toMatch(new RegExp(windowsFileFilter(filter), 'i'));
  });

  it('keeps a negated class from matching either separator', () => {
    const filter = new RegExp(windowsFileFilter('proj/[^/]+$'), 'i');
    expect(filter.test(PATH)).toBe(false);
    expect(filter.test('D:\\a\\my proj\\cart.spec.ts')).toBe(true);
  });

  it.each([
    ['[.-/]cart', '\\cart', true],
    ['[.-/]cart', 'Acart', false],
    ['[/-]cart', '\\cart', true],
    ['[-/]cart', '0cart', false],
    ['x[^.-9]cart', 'x\\cart', false],
    ['x[^.-9]cart', 'xAcart', true],
    ['x[^/]{2}cart', 'xabcart', true],
    ['[\\\\]cart', '\\cart', true],
    ['[abc]cart', '\\cart', false],
  ])('keeps the ranges of %s when matching %s', (filter, text, matches) => {
    expect(new RegExp(`^${windowsFileFilter(filter)}$`).test(text)).toBe(matches);
  });

  it.each(['', '\\', '/a'])('handles many unclosed classes followed by "%s" quickly', (end) => {
    // Quadratic scanning would take far longer than the test timeout.
    const filter = '['.repeat(300_000) + end;
    expect(windowsFileFilter(filter)).toBe(filter);
  });

  it.each([
    ['[z-a]/', '[z-a][\\\\/]'],
    ['/users/cart/i', '/users[\\\\/]cart/i'],
    ['/users/cart/:12', '/users[\\\\/]cart/:12'],
    ['users/cart.spec.ts:12:3', 'users[\\\\/]cart.spec.ts:12:3'],
    ['\\[id\\]\\.spec', '\\[id\\]\\.spec'],
    ['(', '('],
  ])('keeps the rest of %s', (filter, expected) => {
    expect(windowsFileFilter(filter)).toBe(expected);
  });
});
