/**
 * End-to-end tests that boot the built dist/index.js as a real subprocess via
 * StdioClientTransport and drive all four MCP tools against a minimal fixture
 * Playwright project at test/fixtures/pw-project/.
 *
 * Skipped automatically (with a console.warn) when the Playwright Chromium
 * browser is not present in the local browser cache. In CI this is an error.
 */

import { afterAll, assert, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Client,
  ProtocolErrorCode,
  UnsupportedProtocolVersionError,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { spawnSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { createServer, type AddressInfo } from 'net';
import { rm } from 'fs/promises';
import { setTimeout as delay } from 'timers/promises';
import { homedir, tmpdir } from 'os';
import { dirname, isAbsolute, join, normalize, resolve } from 'path';
import { fileURLToPath } from 'url';
import pkg from '../package.json' with { type: 'json' };
import type { FailedTestsResponse, FailureGroupsResponse } from '../src/csv-responses.js';
import { readCsv } from './helpers/csv.js';
import type { FailedTestsResult, FullFailedTestsResult } from './helpers/mcp.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PW_PROJECT = resolve(__dirname, 'fixtures/pw-project');
const DIST_INDEX = resolve(__dirname, '../dist/index.js');
const PW_CLI = join(PW_PROJECT, 'node_modules/@playwright/test/cli.js');

function fixtureInstalled(): boolean {
  return existsSync(join(PW_PROJECT, 'node_modules', '.bin', 'playwright'));
}

function chromiumInstalled(): boolean {
  const cacheDir =
    process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright');
  try {
    return readdirSync(cacheDir).some((e) => e.startsWith('chromium-'));
  } catch {
    return false;
  }
}

const skipReasons: string[] = [];
if (!existsSync(DIST_INDEX)) skipReasons.push('server not built — run: npm run build');
if (!fixtureInstalled())
  skipReasons.push('fixture not installed — run: npm ci --prefix test/fixtures/pw-project');
if (!chromiumInstalled())
  skipReasons.push(
    'Chromium not in Playwright cache — run: cd test/fixtures/pw-project && npx playwright install --with-deps chromium'
  );

const SKIP = skipReasons.length > 0;
if (SKIP) {
  const message = '[e2e] e2e suite skipped:\n' + skipReasons.map((r) => `  • ${r}`).join('\n');
  // A skipped suite must not pass as a green CI job.
  if (process.env.CI) throw new Error(message);
  console.warn(message);
}

type TextContent = { type: 'text'; text: string };

const TOOL_NAMES = [
  'get_failed_tests',
  'get_run_status',
  'get_test_attachment',
  'list_tests',
  'run_tests',
];

function serverEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function serverTransport(cwd = PW_PROJECT, env = serverEnvironment()) {
  return new StdioClientTransport({
    command: 'node',
    args: [DIST_INDEX],
    cwd,
    env,
  });
}

describe.skipIf(!existsSync(DIST_INDEX))('MCP stdio protocol negotiation', () => {
  it('selects the modern era in auto mode and exposes working tools', async () => {
    const modernClient = new Client(
      { name: 'modern-e2e-client', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } }
    );

    try {
      await modernClient.connect(serverTransport());
      expect(modernClient.getProtocolEra()).toBe('modern');

      const tools = await modernClient.listTools();
      expect(tools.tools.map(({ name }) => name).sort()).toEqual(TOOL_NAMES);

      const status = await modernClient.callTool({
        name: 'get_run_status',
        arguments: { format: 'json' },
      });
      expect(status.isError).toBeFalsy();
      const idle = JSON.parse((status.content as TextContent[])[0].text);
      expect(idle).toMatchObject({ runId: null, state: 'idle' });
      expect(idle).not.toHaveProperty('tracking');
      expect(idle).not.toHaveProperty('resultsFile');

      const fullStatus = await modernClient.callTool({
        name: 'get_run_status',
        arguments: { detail: 'full', format: 'json' },
      });
      expect(fullStatus.isError).toBeFalsy();
      expect(JSON.parse((fullStatus.content as TextContent[])[0].text)).toMatchObject({
        state: 'idle',
        tracking: false,
        resultsFile: expect.any(Object),
      });
    } finally {
      await modernClient.close();
    }
  }, 30_000);

  it('keeps the default client on the legacy era with the same tool surface', async () => {
    const legacyClient = new Client({ name: 'legacy-e2e-client', version: '1.0.0' });

    try {
      await legacyClient.connect(serverTransport());
      expect(legacyClient.getProtocolEra()).toBe('legacy');
      const tools = await legacyClient.listTools();
      expect(tools.tools.map(({ name }) => name).sort()).toEqual(TOOL_NAMES);
    } finally {
      await legacyClient.close();
    }
  }, 30_000);

  it('rejects a pinned unsupported revision without falling back', async () => {
    const pinnedClient = new Client(
      { name: 'pinned-e2e-client', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2099-01-01' } } }
    );

    try {
      let rejection: unknown;
      try {
        await pinnedClient.connect(serverTransport());
      } catch (error) {
        rejection = error;
      }

      expect(rejection).toBeInstanceOf(UnsupportedProtocolVersionError);
      expect(rejection).toMatchObject({
        code: ProtocolErrorCode.UnsupportedProtocolVersion,
        data: {
          requested: '2099-01-01',
          supported: expect.arrayContaining(['2026-07-28']),
        },
      });
      expect(pinnedClient.getProtocolEra()).toBeUndefined();
    } finally {
      await pinnedClient.close();
    }
  }, 30_000);
});

let client: Client;

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parseResult(result: Awaited<ReturnType<typeof client.callTool>>) {
  expect(result.isError).toBeFalsy();
  return JSON.parse((result.content as TextContent[])[0].text);
}

describe.skipIf(!existsSync(DIST_INDEX) || !fixtureInstalled())('background progress', () => {
  it.each(['line', 'list', 'dot', 'json', 'list,json'])(
    'tracks %s reporting',
    async (reporters) => {
      const cwd = join(PW_PROJECT, 'progress');
      const monitor = new Client({ name: 'progress-client', version: '1.0.0' });
      await monitor.connect(
        serverTransport(cwd, { ...serverEnvironment(), FIXTURE_REPORTERS: reporters })
      );
      try {
        const { runId, progress } = parseResult(
          await monitor.callTool({
            name: 'run_tests',
            arguments: { wait: false, workers: 2, retries: 1, timeout: 30_000, format: 'json' },
          })
        );
        expect(progress).toEqual({ current: null, total: null });
        const counts: number[] = [];
        let status;
        do {
          await delay(50);
          status = parseResult(
            await monitor.callTool({ name: 'get_run_status', arguments: { runId, format: 'json' } })
          );
          expect(status).not.toHaveProperty('command');
          expect(status).not.toHaveProperty('pid');
          if (status.state === 'running' && status.progress.current !== null) {
            expect(status.progress.total).toBe(3);
            expect(status.progress.current).toBeGreaterThanOrEqual(counts.at(-1) ?? 0);
            expect(status.progress.current).toBeLessThanOrEqual(3);
            counts.push(status.progress.current);
          }
        } while (status.state === 'running');
        expect(status.state).toBe('completed');
        expect(counts).toEqual(expect.arrayContaining([2, 3]));
        expect(status.progress).toEqual({ current: 3, total: 3 });
        if (reporters.includes('json')) {
          expect(status.stats).toMatchObject({ expected: 2, flaky: 1 });
          const report = JSON.parse(readFileSync(join(cwd, 'test-results/results.json'), 'utf8'));
          expect(report.config.reporter.map(([name]: string[]) => name)).toEqual(
            reporters.split(',')
          );
          const attachment = report.suites[0].specs[1].tests[0].results[0].attachments[0];
          expect(existsSync(attachment.path)).toBe(true);
        }
      } finally {
        await monitor.close();
      }
    }
  );
});

describe.skipIf(!existsSync(DIST_INDEX) || !fixtureInstalled())('list_tests CLI parity', () => {
  const cwd = join(PW_PROJECT, 'discovery');
  const discovery = new Client({ name: 'discovery-client', version: '1.0.0' });

  // Every test body in this fixture writes the marker.
  const executedMarker = join(cwd, 'executed.marker');

  beforeAll(async () => {
    rmSync(executedMarker, { force: true });
    await discovery.connect(serverTransport(cwd));
  });
  afterAll(async () => {
    await discovery.close();
    expect(existsSync(executedMarker)).toBe(false);
  });

  const listTests = (args: Record<string, unknown>) =>
    discovery.callTool({ name: 'list_tests', arguments: { ...args, format: 'json' } });

  function cliList(args: string[]) {
    const { status, stdout, stderr } = spawnSync(
      // Not `npx`, which is a .cmd file on Windows and cannot be started without a shell.
      process.execPath,
      [PW_CLI, 'test', '--list', '--reporter=list', ...args],
      { cwd, encoding: 'utf8' }
    );
    return { status, stderr, lines: stdout.trim().split('\n').slice(1) };
  }

  interface Entry {
    project: string;
    file: string;
    line: number;
    column: number;
    suites: string[];
    title: string;
    specFile?: string;
  }

  function totalLine({ count, fileCount }: { count: number; fileCount: number }) {
    const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
    return `Total: ${plural(count, 'test')} in ${plural(fileCount, 'file')}`;
  }

  /** Renders a full-detail response the way the CLI prints its inventory, with native paths. */
  function asCliLines(data: { count: number; fileCount: number; tests: Entry[] }) {
    return [
      ...data.tests.map(
        (t) =>
          `  [${t.project}] › ${[`${normalize(t.file)}:${t.line}:${t.column}`, ...t.suites, t.title].join(' › ')}`
      ),
      totalLine(data),
    ];
  }

  it.each<[Record<string, unknown>, string[], number]>([
    [{}, [], 25],
    [{ project: 'mobile' }, ['--project=mobile'], 6],
    [
      { project: ['Desktop Firefox', 'MOBILE'] },
      ['--project=Desktop Firefox', '--project=MOBILE'],
      15,
    ],
    [{ project: 'Desktop *' }, ['--project=Desktop *'], 19],
    [{ spec: 'tests/nested/profile.spec.ts' }, ['tests/nested/profile.spec.ts'], 7],
    [{ spec: '(profile|absent)\\.spec' }, ['(profile|absent)\\.spec'], 7],
    [{ spec: 'checkout.spec.ts:6' }, ['checkout.spec.ts:6'], 3],
    [{ tag: '@smoke' }, ['--grep=@smoke'], 5],
    [{ grep: 'Checkout shows (total|tax)' }, ['--grep=Checkout shows (total|tax)'], 3],
    [{ grepInvert: 'shared|@smoke' }, ['--grep-invert=shared|@smoke'], 10],
    [
      { project: 'desktop*', spec: 'checkout', grep: 'signed', grepInvert: 'signed out' },
      ['--project=desktop*', '--grep=signed', '--grep-invert=signed out', 'checkout'],
      2,
    ],
  ])('matches the CLI inventory for %j', async (args, cliArgs, count) => {
    const cli = cliList(cliArgs);
    expect(cli.status).toBe(0);
    const data = parseResult(await listTests({ ...args, detail: 'full' }));
    expect(data.count).toBe(count);
    expect(asCliLines(data).sort()).toEqual(cli.lines.sort());

    const { files, ...totals } = parseResult(await listTests({ ...args, detail: 'summary' }));
    const { tests, ...fullTotals } = data;
    expect(totals).toEqual(fullTotals);
    expect(cli.lines).toContain(totalLine(totals));
    const perFile = files.flatMap((f: { project: string; file: string; tests: number }) =>
      Array(f.tests).fill(`${f.project} ${f.file}`)
    );
    expect(perFile.sort()).toEqual(
      tests.map((t: Entry) => `${t.project} ${t.specFile ?? t.file}`).sort()
    );
  });

  it('summarizes tests by project and loading spec file', async () => {
    const summary = parseResult(await listTests({ detail: 'summary' }));
    expect(summary).toEqual({
      count: 25,
      logicalTestCount: 10,
      fileCount: 3,
      files: [
        { project: 'Desktop Chrome', file: 'checkout.spec.ts', tests: 6 },
        { project: 'Desktop Chrome', file: 'nested/profile.spec.ts', tests: 4 },
        { project: 'Desktop Firefox', file: 'checkout.spec.ts', tests: 6 },
        { project: 'Desktop Firefox', file: 'nested/profile.spec.ts', tests: 3 },
        { project: 'mobile', file: 'checkout.spec.ts', tests: 6 },
      ],
    });
  });

  it('reports identity, tags and counts for each project occurrence', async () => {
    const data = parseResult(await listTests({ detail: 'full', grep: 'shows total' }));
    expect(data).toMatchObject({ count: 3, logicalTestCount: 1, fileCount: 1 });
    expect(data.tests[0]).toEqual({
      project: 'Desktop Chrome',
      file: 'checkout.spec.ts',
      line: 6,
      column: 7,
      suites: ['Checkout'],
      title: 'shows total',
      tags: ['@smoke', '@cart'],
    });
  });

  it('returns one CSV line per listed test by default', async () => {
    const args = { detail: 'full', grep: 'shows total' };
    const result = await discovery.callTool({ name: 'list_tests', arguments: args });
    expect(result.isError).toBeFalsy();
    const { rows } = readCsv((result.content as TextContent[])[0].text);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      count: '3',
      logicalTestCount: '1',
      fileCount: '1',
      project: 'Desktop Chrome',
      file: 'checkout.spec.ts',
      line: '6',
      column: '7',
      title: 'shows total',
      suite1: 'Checkout',
      tag1: '@smoke',
      tag2: '@cart',
    });
    expect(rows.slice(1).map((row) => row.count)).toEqual([null, null]);
  });

  it('lists each logical test once by default', async () => {
    const [brief, full] = [
      parseResult(await listTests({})),
      parseResult(await listTests({ detail: 'full' })),
    ];
    expect(Object.keys(brief)).toEqual(['count', 'tests']);
    expect(Object.keys(brief.tests[0])).toEqual(['title', 'file', 'suites', 'tags']);
    // Brief detail reports the nearest suite's file, so it merges the nested
    // shared test of both specs; full detail tells them apart by specFile.
    expect(brief.count).toBe(9);
    expect(full.logicalTestCount).toBe(10);
  });

  it('names the loading spec of tests declared in a helper', async () => {
    const data = parseResult(
      await listTests({ detail: 'full', project: 'Desktop Chrome', grep: 'shared nested' })
    );
    expect(data).toMatchObject({ count: 2, logicalTestCount: 2, fileCount: 1 });
    expect(
      data.tests.map((t: { file: string; specFile: string }) => [t.file, t.specFile]).sort()
    ).toEqual([
      ['shared.ts', 'checkout.spec.ts'],
      ['shared.ts', 'nested/profile.spec.ts'],
    ]);
  });

  it.each<[Record<string, unknown>, string[], string]>([
    [{ project: 'nope' }, ['--project=nope'], 'Project(s) "nope" not found. Available projects:'],
    [{ project: 'nope*' }, ['--project=nope*'], 'No projects matched. Available projects:'],
    [{ grep: '(' }, ['--grep=('], 'Invalid regular expression'],
    [{ spec: '(' }, ['('], 'Invalid regular expression'],
    [{ grep: 'matches nothing' }, ['--grep=matches nothing'], 'No tests found'],
    [{ spec: '--config=absent.ts' }, ['--', '--config=absent.ts'], 'No tests found'],
  ])('fails like the CLI for %j', async (args, cliArgs, message) => {
    const cli = cliList(cliArgs);
    expect(cli.status).toBe(1);
    expect(cli.stderr).toContain(message);
    const result = await listTests(args);
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain(message);
    const [summary, full] = [
      await listTests({ ...args, detail: 'summary' }),
      await listTests({ ...args, detail: 'full' }),
    ];
    expect(summary.isError).toBe(true);
    expect(summary.content).toEqual(full.content);
  });

  it('keeps returning an empty list when a tag alone matches nothing', async () => {
    expect(parseResult(await listTests({ tag: '@absent' }))).toEqual({ count: 0, tests: [] });
  });
});

describe.skipIf(!existsSync(DIST_INDEX) || !fixtureInstalled())(
  'list_tests summary without projects',
  () => {
    let cwd: string;
    const summary = new Client({ name: 'summary-client', version: '1.0.0' });
    const listTests = (args: Record<string, unknown>) =>
      summary.callTool({ name: 'list_tests', arguments: args });

    beforeAll(async () => {
      // Inside the fixture project, so that the files can import @playwright/test.
      cwd = mkdtempSync(join(PW_PROJECT, 'summary-'));
      const files = {
        'playwright.config.ts': 'export default {};',
        'shared.ts': `import { test } from '@playwright/test';
export const declareShared = () => test('shared', () => {});`,
        'users/[id] (new).spec.ts': `import { declareShared } from '../shared';
declareShared();`,
        'users/i.spec.ts': `import { test } from '@playwright/test';
test('other', () => {});`,
      };
      mkdirSync(join(cwd, 'users'));
      for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
      await summary.connect(serverTransport(cwd));
    });
    afterAll(async () => {
      await summary.close();
      rmSync(cwd, { recursive: true, force: true });
    });

    it('leaves the project column out of CSV and empty in JSON', async () => {
      const csv = await listTests({ detail: 'summary' });
      expect((csv.content as TextContent[])[0].text).toBe(
        [
          'count,logicalTestCount,fileCount,file,tests',
          '2,2,2,users/[id] (new).spec.ts,1',
          ',,,users/i.spec.ts,1',
        ].join('\n')
      );
      const json = parseResult(await listTests({ detail: 'summary', format: 'json' }));
      expect(json.files).toEqual([
        { project: '', file: 'users/[id] (new).spec.ts', tests: 1 },
        { project: '', file: 'users/i.spec.ts', tests: 1 },
      ]);
    });

    it('lists the helper-declared tests of a summarized file by its escaped name', async () => {
      const { files } = parseResult(await listTests({ detail: 'summary', format: 'json' }));
      const spec = escapeRegExp(files[0].file);
      const data = parseResult(await listTests({ detail: 'full', spec, format: 'json' }));
      expect(data.tests).toMatchObject([
        { title: 'shared', file: 'shared.ts', specFile: 'users/[id] (new).spec.ts' },
      ]);
    });

    it('selects one summarized file among similarly named ones with an anchored spec', async () => {
      const root = join(cwd, 'similar');
      try {
        mkdirSync(root);
        writeFileSync(join(root, 'playwright.config.ts'), 'export default {};');
        for (const name of ['cart', 'shopping-cart']) {
          writeFileSync(
            join(root, `${name}.spec.ts`),
            `import { test } from '@playwright/test';\ntest('${name}', () => {});`
          );
        }
        const args = { workingDirectory: 'similar', format: 'json' };
        const { files } = parseResult(await listTests({ ...args, detail: 'summary' }));
        expect(files.map((f: { file: string }) => f.file)).toEqual([
          'cart.spec.ts',
          'shopping-cart.spec.ts',
        ]);
        const spec = `/${escapeRegExp(files[0].file)}$`;
        const data = parseResult(await listTests({ ...args, spec }));
        expect(data.tests).toMatchObject([{ title: 'cart', file: 'cart.spec.ts' }]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('continues from a summary to a file outside the root test directory', async () => {
      const root = join(cwd, 'external');
      try {
        mkdirSync(join(root, 'tests'), { recursive: true });
        mkdirSync(join(root, 'mobile'));
        writeFileSync(
          join(root, 'playwright.config.ts'),
          "export default { testDir: './tests', projects: [{ name: 'web' }, { name: 'mobile', testDir: './mobile' }] };"
        );
        for (const dir of ['tests', 'mobile']) {
          writeFileSync(
            join(root, dir, 'cart.spec.ts'),
            `import { test } from '@playwright/test';\ntest('${dir}', () => {});`
          );
        }
        const args = { workingDirectory: 'external', format: 'json' };
        const { files } = parseResult(await listTests({ ...args, detail: 'summary' }));
        expect(files.map((f: { project: string }) => f.project)).toEqual(['web', 'mobile']);
        const spec = escapeRegExp(files[1].file);
        const data = parseResult(await listTests({ ...args, detail: 'full', spec }));
        expect(data.tests).toMatchObject([{ project: 'mobile', title: 'mobile' }]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('reports a spec file that cannot be loaded like full does', async () => {
      const broken = join(cwd, 'broken.spec.ts');
      writeFileSync(broken, "throw new Error('cannot load');");
      try {
        const [result, full] = [
          await listTests({ detail: 'summary' }),
          await listTests({ detail: 'full' }),
        ];
        expect(result.isError).toBe(true);
        expect((result.content as TextContent[])[0].text).toContain('cannot load');
        expect(result.content).toEqual(full.content);
      } finally {
        rmSync(broken);
      }
    });
  }
);

describe.skipIf(!existsSync(DIST_INDEX) || !fixtureInstalled())(
  'project folder with spaces',
  () => {
    // Shell syntax of both cmd.exe and POSIX shells. No shell may ever interpret these.
    const SHELL_TEXTS = [
      'a & echo injected > injected.txt',
      '%PATH%',
      '"; echo injected > injected.txt; "',
      '$(echo injected > injected.txt)',
    ];
    let cwd: string;
    const spaced = new Client({ name: 'spaces-client', version: '1.0.0' });
    const call = async (name: string, args: Record<string, unknown>) =>
      parseResult(await spaced.callTool({ name, arguments: { ...args, format: 'json' } }));

    async function runInBackground(args: Record<string, unknown>) {
      let status = await call('run_tests', { ...args, wait: false });
      expect(status.state).toBe('running');
      const { runId } = status;
      while (status.state === 'running') {
        await delay(100);
        status = await call('get_run_status', { runId });
      }
      return status;
    }

    beforeAll(async () => {
      cwd = mkdtempSync(join(PW_PROJECT, 'summary- with spaces '));
      const testFile = (...titles: string[]) =>
        `import { test } from '@playwright/test';\n` +
        titles
          .map((title) => {
            const body = title === 'fails' ? "throw new Error('expected failure');" : '';
            return `test(${JSON.stringify(title)}, () => { ${body} });\n`;
          })
          .join('');
      const files = {
        'playwright.config.ts': `export default {
        testDir: './tests',
        reporter: [['json', { outputFile: 'test-results/results.json' }]],
        projects: [{ name: 'web' }, { name: 'mobile', testDir: './my mobile' }],
      };`,
        'tests/my users/cart.spec.ts': testFile('passes', 'fails'),
        'tests/my users/shopping-cart.spec.ts': testFile('other'),
        'tests/[id] (new).spec.ts': testFile('special'),
        'tests/shell.spec.ts': testFile(...SHELL_TEXTS),
        'my mobile/cart.spec.ts': testFile('mobile'),
      };
      for (const [name, content] of Object.entries(files)) {
        mkdirSync(dirname(join(cwd, name)), { recursive: true });
        writeFileSync(join(cwd, name), content);
      }
      await spaced.connect(serverTransport(cwd));
    });
    afterAll(async () => {
      await spaced.close();
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
    });

    it('runs only the selected file, waiting or in the background', async () => {
      const spec = 'tests/my users/cart.spec.ts';
      const { stats, tests } = await call('run_tests', { spec, detail: 'full' });
      expect(stats).toMatchObject({ expected: 1, unexpected: 1, skipped: 0 });
      expect(tests.map((t: { title: string }) => t.title)).toEqual(['passes', 'fails']);

      const status = await runInBackground({ spec });
      expect(status).toMatchObject({ state: 'failed', exitCode: 1, error: null });
      expect(status.stats).toMatchObject({ expected: 1, unexpected: 1, skipped: 0 });
    });

    it.each([
      ['tests/[id] (new).spec.ts', 'special'],
      ['tests/my users/cart.spec.ts:2', 'passes'],
    ])('runs the test of %s', async (spec, title) => {
      const { tests } = await call('run_tests', { spec, detail: 'full' });
      expect(tests).toMatchObject([{ title }]);
    });

    it('lists only the tests of each summarized file', async () => {
      const { files } = await call('list_tests', { detail: 'summary' });
      expect(files).toHaveLength(5);
      expect(files.filter(({ file }: { file: string }) => isAbsolute(file))).toHaveLength(1);

      for (const { project, file, tests } of files) {
        const spec = `${isAbsolute(file) ? '' : '/'}${escapeRegExp(file)}$`;
        const listed = await call('list_tests', { detail: 'summary', spec });
        expect(listed.files).toEqual([{ project, file, tests }]);
      }
    });

    it.each(SHELL_TEXTS)('passes %s to Playwright unchanged', async (text) => {
      const grep = escapeRegExp(text);
      const listed = await call('list_tests', { grep });
      expect(listed.tests).toMatchObject([{ title: text }]);
      const run = await call('run_tests', { tag: grep, detail: 'full' });
      expect(run.tests).toMatchObject([{ title: text }]);

      const reportFile = join(cwd, 'test-results/results.json');
      rmSync(reportFile);
      expect((await runInBackground({ tag: grep })).state).toBe('completed');
      const report = JSON.parse(readFileSync(reportFile, 'utf8'));
      const specs = report.suites.flatMap((suite: { specs: { title: string }[] }) => suite.specs);
      expect(specs.map((spec: { title: string }) => spec.title)).toEqual([text]);

      const unknown = await spaced.callTool({ name: 'list_tests', arguments: { project: text } });
      expect((unknown.content as TextContent[])[0].text).toContain(`"${text}" not found`);
      expect(existsSync(join(cwd, 'injected.txt'))).toBe(false);
    });
  }
);

describe.skipIf(!existsSync(DIST_INDEX))('project without Playwright', () => {
  it('reports the missing installation and keeps the server running', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'pw-report-mcp-none-'));
    const missing = new Client({ name: 'missing-client', version: '1.0.0' });
    try {
      await missing.connect(serverTransport(cwd));
      for (const [name, args] of [
        ['run_tests', {}],
        ['run_tests', { wait: false }],
        ['list_tests', {}],
      ] as const) {
        const result = await missing.callTool({ name, arguments: args });
        expect(result.isError).toBe(true);
        expect((result.content as TextContent[])[0].text).toContain('Playwright was not found');
      }
      const status = await missing.callTool({ name: 'get_run_status', arguments: {} });
      expect(status.isError).toBeFalsy();
    } finally {
      await missing.close();
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});

/**
 * Windows cannot remove the working directory of a running process. Stopped processes
 * need a moment to disappear, but one that keeps running fails the test after 11 seconds.
 */
function removeUnusedDir(dir: string) {
  return rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

function isAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/**
 * Connects to a server for a project whose only test starts a browser and then runs
 * `hang`. `expectStopped` checks that Playwright, its worker, the browser, and the web
 * server have started, and that all of them are gone before the deadline.
 */
async function withHangingProject(
  hang: string,
  test: (project: {
    server: Client;
    transport: StdioClientTransport;
    readPids: () => number[];
    expectStopped: (deadline: number) => Promise<void>;
  }) => Promise<void>,
  mode: 'legacy' | 'auto' = 'legacy'
) {
  const cwd = mkdtempSync(join(PW_PROJECT, 'summary-hanging-'));
  const server = new Client(
    { name: 'hanging-client', version: '1.0.0' },
    { versionNegotiation: { mode } }
  );
  const pidFiles = ['pids.json', 'web-server.json'].map((name) => join(cwd, name));
  const readPids = (): number[] =>
    pidFiles.filter(existsSync).flatMap((file) => JSON.parse(readFileSync(file, 'utf8')));
  const expectStopped = async (deadline: number) => {
    // Written only after the browser started, so the run did hang where intended.
    const pids = readPids();
    expect(pids).toHaveLength(4);
    while (pids.some(isAlive) && Date.now() < deadline) await delay(200);
    expect(pids.map(isAlive)).toEqual([false, false, false, false]);
    expect(Date.now()).toBeLessThan(deadline);
  };
  try {
    const port = await freePort();
    writeFileSync(
      join(cwd, 'web-server.mjs'),
      `import { writeFileSync } from 'fs';
import { createServer } from 'http';
writeFileSync('web-server.json', JSON.stringify([process.pid]));
createServer((request, response) => response.end('ok')).listen(${port}, '127.0.0.1');`
    );
    writeFileSync(
      join(cwd, 'playwright.config.ts'),
      `export default {
  timeout: 0,
  webServer: { command: 'node web-server.mjs', url: 'http://127.0.0.1:${port}' },
};`
    );
    writeFileSync(
      join(cwd, 'hang.spec.ts'),
      `import { chromium, test } from '@playwright/test';
import { writeFileSync } from 'fs';
test('hangs', async () => {
  const browser = await chromium.launchServer();
  writeFileSync('pids.json', JSON.stringify([process.ppid, process.pid, browser.process().pid]));
  ${hang}
});`
    );
    const transport = serverTransport(cwd);
    await server.connect(transport);
    await test({ server, transport, readPids, expectStopped });
  } finally {
    for (const pid of readPids().filter(isAlive)) process.kill(pid, 'SIGKILL');
    await server.close();
    await removeUnusedDir(cwd);
  }
}

// A busy worker cannot shut itself down, so the server must stop it.
const BUSY = 'for (;;);';
const WAITING = 'await new Promise(() => {});';

describe.skipIf(SKIP)('timed-out run', () => {
  it.concurrent.each([
    { wait: true, test: 'busy', hang: BUSY },
    { wait: false, test: 'busy', hang: BUSY },
    { wait: true, test: 'waiting', hang: WAITING },
  ])(
    'leaves no Playwright, browser, or web server process with wait $wait and a $test test',
    async ({ wait, hang }) => {
      await withHangingProject(hang, async ({ server, expectStopped }) => {
        const deadline = Date.now() + 15_000 + 10_000;
        const result = await server.callTool({
          name: 'run_tests',
          arguments: { wait, timeout: 15_000, format: 'json' },
        });
        if (wait) {
          expect(result.isError).toBe(true);
          expect((result.content as TextContent[])[0].text).toContain('exceeded the 15000ms');
        } else {
          expect((await finishedStatus(server, parseResult(result).runId)).state).toBe('timedOut');
        }
        await expectStopped(deadline);
      });
    },
    90_000
  );
});

describe.skipIf(SKIP)('cancelled call', () => {
  it.concurrent.each([
    { era: 'legacy', mode: 'legacy', test: 'busy', hang: BUSY },
    { era: 'modern', mode: 'auto', test: 'waiting', hang: WAITING },
  ] as const)(
    'leaves no Playwright, browser, or web server process with a $era client and a $test test',
    async ({ era, mode, hang }) => {
      await withHangingProject(
        hang,
        async ({ server, readPids, expectStopped }) => {
          expect(server.getProtocolEra()).toBe(era);
          const call = new AbortController();
          const result = server.callTool(
            { name: 'run_tests', arguments: { timeout: 80_000 } },
            { signal: call.signal }
          );
          result.catch(() => {});
          await vi.waitFor(() => expect(readPids()).toHaveLength(4), {
            timeout: 30_000,
            interval: 100,
          });

          const deadline = Date.now() + 10_000;
          call.abort();
          await expect(result).rejects.toThrow();
          await expectStopped(deadline);
        },
        mode
      );
    },
    90_000
  );
});

describe.skipIf(SKIP)('closed server', () => {
  it.concurrent.each([
    { by: 'the client', wait: true },
    { by: 'the client', wait: false },
    // Windows ends the process at once, without a signal that it could handle.
    ...(process.platform === 'win32' ? [] : [{ by: 'SIGTERM', wait: true }]),
  ])(
    'leaves no Playwright, browser, or web server process when closed by $by with wait $wait',
    async ({ by, wait }) => {
      await withHangingProject(BUSY, async ({ server, transport, readPids, expectStopped }) => {
        const serverPid = transport.pid;
        assert(serverPid);
        const call = server.callTool({
          name: 'run_tests',
          arguments: { wait, timeout: 80_000 },
        });
        call.catch(() => {});
        await vi.waitFor(() => expect(readPids()).toHaveLength(4), {
          timeout: 30_000,
          interval: 100,
        });

        const deadline = Date.now() + 6_000;
        if (by === 'SIGTERM') process.kill(serverPid, by);
        else await server.close();
        await expectStopped(deadline);
        await vi.waitFor(() => expect(isAlive(serverPid)).toBe(false), { timeout: 5_000 });
      });
    },
    90_000
  );
});

async function finishedStatus(from: Client, runId: string) {
  for (;;) {
    const status = parseResult(
      await from.callTool({ name: 'get_run_status', arguments: { runId, format: 'json' } })
    );
    if (status.state !== 'running') return status;
    await delay(200);
  }
}

describe.skipIf(SKIP)('concurrent runs', () => {
  const SLOW_MS = 25_000;

  /** Starts a server for a folder with one Playwright project per entry of `specs`. */
  async function withProjects(
    specs: Record<string, string>,
    test: (server: Client, root: string) => Promise<void>
  ) {
    const root = mkdtempSync(join(PW_PROJECT, 'summary-concurrent-'));
    const server = new Client({ name: 'concurrent-client', version: '1.0.0' });
    try {
      for (const [name, spec] of Object.entries(specs)) {
        mkdirSync(join(root, name));
        writeFileSync(
          join(root, name, 'playwright.config.ts'),
          `export default {
  timeout: 0,
  reporter: [['json', { outputFile: 'test-results/results.json' }]],
};`
        );
        writeFileSync(join(root, name, 'example.spec.ts'), spec);
      }
      await server.connect(serverTransport(root));
      await test(server, root);
    } finally {
      await server.close();
      await removeUnusedDir(root);
    }
  }

  const sleepingTest = (ms: number) =>
    `import { test } from '@playwright/test';
import { writeFileSync } from 'fs';
test('sleeps', async () => {
  writeFileSync('started', '');
  await new Promise((resolve) => setTimeout(resolve, ${ms}));
});`;
  const waitForFile = (file: string) =>
    vi.waitFor(() => assert(existsSync(file), `${file} is missing`), {
      timeout: 20_000,
      interval: 100,
    });

  it.concurrent.each([
    { tool: 'run_tests', slow: sleepingTest(SLOW_MS) },
    {
      tool: 'list_tests',
      slow: `import { test } from '@playwright/test';
import { writeFileSync } from 'fs';
writeFileSync('started', '');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${SLOW_MS});
test('loads slowly', () => {});`,
    },
  ])(
    'stops a background run on time and reports its status during $tool',
    async ({ tool, slow }) => {
      await withProjects({ stuck: sleepingTest(120_000), slow }, async (server, root) => {
        const launchedAt = Date.now();
        const started = parseResult(
          await server.callTool({
            name: 'run_tests',
            arguments: {
              workingDirectory: 'stuck',
              wait: false,
              timeout: 10_000,
              format: 'json',
            },
          })
        );
        let foregroundDone = false;
        const foreground = server
          .callTool(
            { name: tool, arguments: { workingDirectory: 'slow', timeout: 60_000 } },
            { timeout: 80_000 }
          )
          .finally(() => (foregroundDone = true));
        // A failed assertion below closes the server, which rejects this call.
        foreground.catch(() => {});
        await waitForFile(join(root, 'slow', 'started'));
        expect(Date.now() - launchedAt).toBeLessThan(10_000);

        const status = await finishedStatus(server, started.runId);
        expect(foregroundDone).toBe(false);
        expect(status.state).toBe('timedOut');
        expect(status.elapsedMs).toBeLessThan(15_000);
        expect(Date.now() - launchedAt).toBeLessThan(16_000);
        expect((await foreground).isError).toBeFalsy();
      });
    },
    120_000
  );

  it.concurrent(
    'cancels only the chosen calls and then continues with the next one',
    async () => {
      const slowToLoad = `import { test } from '@playwright/test';
import { writeFileSync } from 'fs';
writeFileSync('pid', String(process.pid));
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80_000);
test('loads slowly', () => {});`;
      const specs = {
        background: sleepingTest(SLOW_MS),
        active: slowToLoad,
        waiting: `require('fs').writeFileSync('loaded', '');`,
        // Passes only if the cancelled process is gone when this run starts.
        next: `import { expect, test } from '@playwright/test';
import { readFileSync } from 'fs';
test('runs alone', () => {
  const pid = Number(readFileSync('../active/pid', 'utf8'));
  expect(() => process.kill(pid, 0)).toThrow('ESRCH');
});`,
      };
      await withProjects(specs, async (server, root) => {
        const call = (name: string, args: Record<string, unknown>) => {
          const controller = new AbortController();
          const result = server.callTool(
            { name, arguments: { ...args, format: 'json' } },
            { signal: controller.signal, timeout: 80_000 }
          );
          result.catch(() => {});
          return { result, cancel: () => controller.abort() };
        };
        const { runId } = parseResult(
          await call('run_tests', { workingDirectory: 'background', wait: false }).result
        );
        const active = call('list_tests', { workingDirectory: 'active', timeout: 80_000 });
        const waiting = call('run_tests', { workingDirectory: 'waiting' });
        const next = call('run_tests', { workingDirectory: 'next' });
        await waitForFile(join(root, 'active', 'pid'));
        await waitForFile(join(root, 'background', 'started'));

        waiting.cancel();
        // Longer than the 3 seconds after which a run that is being stopped is killed.
        await delay(4_000);
        const pid = Number(readFileSync(join(root, 'active', 'pid'), 'utf8'));
        expect(isAlive(pid)).toBe(true);

        active.cancel();
        await vi.waitFor(() => expect(isAlive(pid)).toBe(false), {
          timeout: 10_000,
          interval: 100,
        });
        expect(parseResult(await next.result).stats).toMatchObject({ expected: 1, unexpected: 0 });
        expect(existsSync(join(root, 'waiting', 'loaded'))).toBe(false);
        expect(await finishedStatus(server, runId)).toMatchObject({
          state: 'completed',
          exitCode: 0,
        });
      });
    },
    120_000
  );

  it.concurrent(
    'never overlaps two runs of one project',
    async () => {
      const spec = `import { test } from '@playwright/test';
import { appendFileSync } from 'fs';
test('logs', async () => {
  appendFileSync('log.txt', 'start ');
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  appendFileSync('log.txt', 'end ');
});`;
      await withProjects({ project: spec }, async (server, root) => {
        const log = join(root, 'project', 'log.txt');
        // The same directory where the file system ignores case, as on macOS and Windows.
        const alias = existsSync(join(root, 'PROJECT')) ? 'PROJECT' : 'project';
        const run = (wait: boolean, workingDirectory = 'project') =>
          server.callTool({
            name: 'run_tests',
            arguments: { workingDirectory, wait, format: 'json' },
          });
        const errorText = (result: Awaited<ReturnType<typeof run>>) => {
          expect(result.isError).toBe(true);
          return (result.content as TextContent[])[0].text;
        };

        const foreground = [run(true), run(true)];
        for (const call of foreground) call.catch(() => {});
        await waitForFile(log);
        expect(errorText(await run(false, alias))).toContain(
          'A foreground Playwright run is active'
        );
        for (const result of await Promise.all(foreground)) {
          expect(parseResult(result).stats).toMatchObject({ expected: 1, unexpected: 0 });
        }

        const { runId } = parseResult(await run(false));
        expect(errorText(await run(true, alias))).toContain(runId);
        expect((await finishedStatus(server, runId)).state).toBe('completed');
        expect(readFileSync(log, 'utf8')).toBe('start end '.repeat(3));
      });
    },
    90_000
  );
});

describe.skipIf(SKIP)('MCP server e2e — fixture Playwright project', () => {
  beforeAll(async () => {
    // Launch the server with cwd = fixture project so default workingDirectory="." resolves there.
    client = new Client({ name: 'e2e-client', version: '1.0.0' });
    await client.connect(serverTransport());
  }, 30_000);

  afterAll(async () => {
    await client?.close();
  });

  // ── server identity ───────────────────────────────────────────────────────
  // Covers the dist-layout branch of loadPackageMeta (dist/index.js with package.json one level up).
  // The source-layout branch is covered by test/server.test.ts.

  describe('server identity', () => {
    it('advertises name and version from package.json', () => {
      const info = client.getServerVersion();
      expect(info).toMatchObject({ name: pkg.name, version: pkg.version });
    });

    it('uses the legacy protocol era by default', () => {
      expect(client.getProtocolEra()).toBe('legacy');
    });
  });

  // ── list_tests ────────────────────────────────────────────────────────────
  // Uses `npx playwright test --list` — no browser run needed, so runs first.

  describe('list_tests', () => {
    it('returns all tests from the fixture project', async () => {
      const data = parseResult(
        await client.callTool({ name: 'list_tests', arguments: { format: 'json' } })
      );
      expect(data.count).toBeGreaterThanOrEqual(3);
      expect(data.tests.map((t: { title: string }) => t.title)).toContain(
        'deliberately fails with attachment'
      );
    });

    it('@smoke tag filter reduces the result count', async () => {
      const all = parseResult(
        await client.callTool({ name: 'list_tests', arguments: { format: 'json' } })
      );
      const smoke = parseResult(
        await client.callTool({ name: 'list_tests', arguments: { tag: '@smoke', format: 'json' } })
      );
      expect(smoke.count).toBeGreaterThan(0);
      expect(smoke.count).toBeLessThan(all.count);
      expect(smoke.tests.every((t: { tags: string[] }) => t.tags.includes('@smoke'))).toBe(true);
    });
  });

  // ── run_tests / get_failed_tests / get_test_attachment ───────────────────
  // One browser run populates results.json; the read-only tools then verify it.
  // The timeout test comes LAST so it does not overwrite results.json before
  // get_failed_tests and get_test_attachment have had a chance to read it.

  describe('after a full browser test run', () => {
    let runData: Record<string, unknown>;

    beforeAll(async () => {
      runData = parseResult(
        await client.callTool({ name: 'run_tests', arguments: { format: 'json' } })
      );
    }, 120_000);

    describe('run_tests', () => {
      it('returns structured stats', () => {
        expect(runData.stats).toMatchObject({
          expected: expect.any(Number),
          unexpected: expect.any(Number),
          skipped: expect.any(Number),
          duration: expect.any(Number),
        });
      });

      it('returns the deliberately failing spec in the default failures list', () => {
        const failures = runData.failures as Array<{ title: string; line: number; error: string }>;
        const failing = failures.find((f) => f.title.includes('deliberately fails'));
        expect(failing).toMatchObject({ line: expect.any(Number), error: expect.any(String) });
        expect(runData).not.toHaveProperty('tests');
      });
    });

    async function getFailed(args: Record<string, unknown>) {
      return parseResult(
        await client.callTool({ name: 'get_failed_tests', arguments: { ...args, format: 'json' } })
      );
    }

    async function getFailingAttachment(args: { detail?: 'full'; pretty?: boolean }) {
      const data: FailedTestsResult | FullFailedTestsResult = await getFailed(args);
      expect(data.failedCount).toBeGreaterThan(0);
      const failing = data.tests.find((t) => t.title === 'deliberately fails with attachment');
      assert.isDefined(failing);
      const attachment = failing.failures[0].attachments.find((a) => a.name === 'error-details');
      assert.isDefined(attachment);
      return { testTitle: failing.title, attachment };
    }

    it('returns the saved attachment path with full detail', async () => {
      const { attachment } = await getFailingAttachment({ detail: 'full', pretty: true });
      expect(attachment.path).toBeTruthy();
    });

    it('returns full details for one failure selected by its listed ID', async () => {
      const listed: FailedTestsResponse = await getFailed({ includeIds: true });
      const failing = listed.tests.find((t) => t.title === 'deliberately fails with attachment');
      assert.isDefined(failing);
      const [{ id }] = failing.failures;

      const { tests } = await getFailed({ detail: 'full', failureId: id });
      expect(tests).toHaveLength(1);
      expect(tests[0]).toMatchObject({
        title: failing.title,
        failures: [{ id, errors: [expect.any(String)] }],
      });
    });

    it('returns the same failures in pages as in one response', async () => {
      const { failedCount, tests }: FailedTestsResponse = await getFailed({});
      const paged: FailedTestsResponse['tests'] = [];
      for (let offset: number | null | undefined = 0; typeof offset === 'number';) {
        const page: FailedTestsResponse = await getFailed({ offset, limit: 1 });
        expect(page).toMatchObject({ failedCount, total: failedCount, offset, limit: 1 });
        expect(page.tests).toHaveLength(1);
        paged.push(...page.tests);
        offset = page.nextOffset;
      }
      expect(paged).toEqual(tests);
    });

    it('groups failures and selects the example of a group', async () => {
      const { groups }: FailureGroupsResponse = await getFailed({ detail: 'groups' });
      const group = groups.find(({ error }) => error?.includes('expect(received).toBe(expected)'));
      assert.isDefined(group);
      expect(group.count).toBeGreaterThan(0);
      expect(group).toMatchObject({ withAdditionalErrors: 0, missingFirstError: 0 });

      const { tests } = await getFailed({ detail: 'full', failureId: group.exampleId });
      expect(tests).toMatchObject([{ failures: [{ id: group.exampleId }] }]);
    });

    it('retrieves a text attachment by title and name from the default get_failed_tests response', async () => {
      const { testTitle, attachment } = await getFailingAttachment({});
      expect(attachment).toEqual({ name: 'error-details' });

      const result = parseResult(
        await client.callTool({
          name: 'get_test_attachment',
          arguments: { testTitle, attachmentName: attachment.name, format: 'json' },
        })
      );
      expect(result.content).toContain('deliberately fails');
    });

    // Runs AFTER get_failed_tests and get_test_attachment to avoid overwriting
    // results.json while those tools still need to read it.
    describe('run_tests timeout parameter', () => {
      it('accepts the timeout parameter without error', async () => {
        const data = parseResult(
          await client.callTool({
            name: 'run_tests',
            arguments: {
              spec: 'tests/homepage.spec.ts',
              timeout: 120_000,
              detail: 'full',
              format: 'json',
            },
          })
        );
        expect(typeof data.exitCode).toBe('number');
        expect(data.stats).toBeDefined();
        expect((data.tests as unknown[]).length).toBeGreaterThan(0);
      }, 60_000);
    });
  });
});
