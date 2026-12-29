/**
 * End-to-end tests that boot the built dist/index.js as a real subprocess via
 * StdioClientTransport and drive all four MCP tools against a minimal fixture
 * Playwright project at test/fixtures/pw-project/.
 *
 * Skipped automatically (with a console.warn) when the Playwright Chromium
 * browser is not present in the local browser cache.
 */

import { afterAll, assert, beforeAll, describe, expect, it } from 'vitest';
import {
  Client,
  ProtocolErrorCode,
  UnsupportedProtocolVersionError,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { spawnSync } from 'child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'fs';
import { setTimeout as delay } from 'timers/promises';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { fileURLToPath } from 'url';
import pkg from '../package.json' with { type: 'json' };
import type { FailedTestsResponse, FailureGroupsResponse } from '../src/csv-responses.js';
import { readCsv } from './helpers/csv.js';
import type { FailedTestsResult, FullFailedTestsResult } from './helpers/mcp.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PW_PROJECT = resolve(__dirname, 'fixtures/pw-project');
const DIST_INDEX = resolve(__dirname, '../dist/index.js');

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
  console.warn('[e2e] e2e suite skipped:\n' + skipReasons.map((r) => `  • ${r}`).join('\n'));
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
      'npx',
      ['playwright', 'test', '--list', '--reporter=list', ...args],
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
  }

  /** Renders a full-detail response the way the CLI prints its inventory. */
  function asCliLines(data: { count: number; fileCount: number; tests: Entry[] }) {
    const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
    return [
      ...data.tests.map(
        (t) =>
          `  [${t.project}] › ${[`${t.file}:${t.line}:${t.column}`, ...t.suites, t.title].join(' › ')}`
      ),
      `Total: ${plural(data.count, 'test')} in ${plural(data.fileCount, 'file')}`,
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
  });

  it('keeps returning an empty list when a tag alone matches nothing', async () => {
    expect(parseResult(await listTests({ tag: '@absent' }))).toEqual({ count: 0, tests: [] });
  });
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
