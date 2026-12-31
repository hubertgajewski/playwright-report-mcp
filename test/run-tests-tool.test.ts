import { accessSync, chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ALLOWED_DIRS,
  client,
  deleteReport,
  FINAL_ERROR_CASES,
  MULTI_ERROR_CASES,
  parseFailedTestsResult,
  parseFullFailedTestsResult,
  parseRunTestsFailuresResult,
  parseRunTestsResult,
  parseRunTestsSummaryResult,
  PLAYWRIGHT_CLI,
  resultsDir,
  setupMcpClient,
  spawnMock,
  spawnSyncMock,
  spawnSyncResult,
  stats,
  suites,
  trySymlink,
  writeCustomReport,
  writeDefaultReport,
  writeReportWithFinalError,
  writeReportWithFinalErrors,
  writeReportWithRetriedErrors,
  writeReportWithResults,
} from './helpers/mcp.js';
import { readCsv } from './helpers/csv.js';
import type { TextContent } from './helpers/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exactFileFilter, findPlaywrightCli } from '../src/playwright-cli.js';

setupMcpClient();

const homepageFilter = exactFileFilter(
  join(ALLOWED_DIRS[0], 'test/fixtures/pw-project/tests/homepage.spec.ts')
);

describe('Playwright launch', () => {
  beforeEach(() => {
    spawnSyncMock.mockClear();
    spawnMock.mockClear();
  });

  it.each(['run_tests', 'list_tests'])('starts the CLI with Node.js for %s', async (name) => {
    await client.callTool({ name, arguments: {} });
    const [executable, args] = spawnSyncMock.mock.calls[0];
    expect(executable).toBe(process.execPath);
    expect((args as string[]).slice(0, 2)).toEqual([PLAYWRIGHT_CLI, 'test']);
    expect(spawnSyncMock.mock.calls[0][2]).not.toHaveProperty('shell');
  });

  it.each([
    ['run_tests', {}],
    ['run_tests', { wait: false }],
    ['list_tests', {}],
  ])('reports a missing Playwright installation for %s %j', async (name, args) => {
    vi.mocked(findPlaywrightCli).mockReturnValueOnce(null);
    const result = await client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('Playwright was not found');
    expect(spawnSyncMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe('run_tests — spec path validation', () => {
  beforeEach(() => spawnSyncMock.mockClear());

  it('rejects spec paths outside the project directory', async () => {
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { spec: '../../etc/passwd' },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('within the project directory');
  });

  it('rejects a missing in-project spec path without spawning Playwright', async () => {
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { spec: 'test/fixtures/pw-project/tests/does-not-exist.spec.ts' },
    });

    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('spec path was not found');
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('reports a spec file in an unsearchable directory as inaccessible, not missing', async () => {
    const blockedDir = mkdtempSync(join(ALLOWED_DIRS[0], 'test', 'fixtures', 'blocked-'));
    const spec = join(blockedDir, 'x.spec.ts');
    writeFileSync(spec, '');
    chmodSync(blockedDir, 0o000);
    try {
      try {
        accessSync(spec);
        console.warn('[test] permissions not enforced for this user — skipping');
        return;
      } catch {
        // expected: the directory cannot be searched
      }
      const result = await client.callTool({ name: 'run_tests', arguments: { spec } });
      expect(result.isError).toBe(true);
      expect((result.content as TextContent[])[0].text).toContain(
        'spec path cannot be accessed (EACCES)'
      );
      expect(spawnSyncMock).not.toHaveBeenCalled();
    } finally {
      chmodSync(blockedDir, 0o755);
      rmSync(blockedDir, { recursive: true, force: true });
    }
  });

  it('accepts an absolute spec path that resolves inside the working directory', async () => {
    // Positive counterpart to the `..` rejection test: `resolve(wd, absPath)` returns
    // absPath unchanged, so the validation must still accept it when it falls within wd.
    const absInside = join(
      ALLOWED_DIRS[0],
      'test',
      'fixtures',
      'pw-project',
      'tests',
      'homepage.spec.ts'
    );
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { spec: absInside },
    });
    expect(result.isError).toBeFalsy();
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    expect(args).toContain(exactFileFilter(absInside));
  });

  it('accepts Playwright line and column filters on a validated spec file', async () => {
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { spec: 'test/fixtures/pw-project/tests/homepage.spec.ts:3:1' },
    });

    expect(result.isError).toBeFalsy();
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    expect(args).toContain(`${homepageFilter}:3:1`);
  });

  it('rejects a missing in-project spec path with a line filter without spawning Playwright', async () => {
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { spec: 'test/fixtures/pw-project/tests/does-not-exist.spec.ts:3' },
    });

    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('spec path was not found');
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('rejects an existing directory passed as a spec without spawning Playwright', async () => {
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { spec: 'test/fixtures/pw-project/tests' },
    });

    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('spec path must point to a file');
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('rejects a spec path whose symlink target escapes the project directory', async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'pw-report-mcp-spec-target-'));
    const outsideSpec = join(outsideDir, 'outside.spec.ts');
    const symlinkSpec = join(resultsDir, 'outside-link.spec.ts');
    writeFileSync(outsideSpec, "import { test } from '@playwright/test';\ntest('x', () => {});\n");

    if (!trySymlink(outsideSpec, symlinkSpec)) {
      rmSync(outsideDir, { recursive: true, force: true });
      console.warn('[test] symlinkSync unavailable — skipping');
      return;
    }

    try {
      const result = await client.callTool({
        name: 'run_tests',
        arguments: { spec: symlinkSpec },
      });

      expect(result.isError).toBe(true);
      const text = (result.content as TextContent[])[0].text;
      expect(text).toContain('resolves via symlink');
      expect(text).toContain('escapes workingDirectory');
      expect(spawnSyncMock).not.toHaveBeenCalled();
    } finally {
      unlinkSync(symlinkSpec);
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('run_tests — timeout', () => {
  beforeEach(() => spawnSyncMock.mockClear());

  it('defaults to 300000 ms when timeout is omitted', async () => {
    await client.callTool({ name: 'run_tests', arguments: {} });
    expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    expect(spawnSyncMock.mock.calls[0][2]).toMatchObject({ timeout: 300_000 });
  });

  it('passes the custom timeout through to spawnSync verbatim (milliseconds)', async () => {
    await client.callTool({ name: 'run_tests', arguments: { timeout: 60_000 } });
    expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    expect(spawnSyncMock.mock.calls[0][2]).toMatchObject({ timeout: 60_000 });
  });

  it('rejects non-positive timeout values', async () => {
    const result = await client.callTool({ name: 'run_tests', arguments: { timeout: 0 } });
    expect(result.isError).toBe(true);
  });

  it('surfaces an explicit error when spawnSync times out under a caller-specified timeout', async () => {
    // Node's spawnSync({ timeout }) populates BOTH error.code='ETIMEDOUT' and signal='SIGTERM'
    // when the timer fires; the error branch runs first, so assert on that path.
    const timeoutError = Object.assign(new Error('spawnSync npx ETIMEDOUT'), { code: 'ETIMEDOUT' });
    spawnSyncMock.mockReturnValueOnce(
      spawnSyncResult({
        status: null,
        signal: 'SIGTERM',
        error: timeoutError,
        stdout: '',
        stderr: '',
      })
    );
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { timeout: 1000 },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('exceeded the 1000ms timeout');
    expect(text).not.toContain('Failed to spawn');
  });

  it('reports the default 300000 ms in the timeout message when no timeout was specified', async () => {
    const timeoutError = Object.assign(new Error('spawnSync npx ETIMEDOUT'), { code: 'ETIMEDOUT' });
    spawnSyncMock.mockReturnValueOnce(
      spawnSyncResult({
        status: null,
        signal: 'SIGTERM',
        error: timeoutError,
        stdout: '',
        stderr: '',
      })
    );
    const result = await client.callTool({ name: 'run_tests', arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('exceeded the 300000ms timeout');
  });
});

describe('run_tests — spawn failure', () => {
  beforeEach(() => spawnSyncMock.mockClear());

  it('returns error when Playwright cannot be spawned', async () => {
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ error: new Error('ENOENT') }));
    const result = await client.callTool({ name: 'run_tests', arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('Failed to spawn Playwright');
    expect(text).toContain('ENOENT');
  });

  it('returns error when Playwright is terminated by a signal', async () => {
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ status: null, signal: 'SIGTERM' }));
    const result = await client.callTool({ name: 'run_tests', arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('Playwright terminated by signal');
    expect(text).toContain('SIGTERM');
    expect(text).not.toContain('"stats"');
  });
});

describe('run_tests — missing results.json', () => {
  beforeEach(() => deleteReport());
  afterEach(() => writeDefaultReport());

  it('returns error referencing stderr when the report file is absent', async () => {
    spawnSyncMock.mockReturnValueOnce(
      spawnSyncResult({ status: 1, stderr: 'reporter failed to write output' })
    );
    const result = await client.callTool({ name: 'run_tests', arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('results.json was not found');
    expect(text).toContain('reporter failed to write output');
  });
});

describe('run_tests — full detail summarization', () => {
  it('returns stats and per-test statuses sourced from the last results.json', async () => {
    const data = parseRunTestsResult(
      await client.callTool({ name: 'run_tests', arguments: { detail: 'full', format: 'json' } })
    );
    expect(data.stats).toEqual(stats);
    expect(data.tests).toHaveLength(2);
    const byTitle = Object.fromEntries(data.tests.map((t) => [t.title, t]));
    expect(byTitle['login succeeds'].ok).toBe(true);
    expect(byTitle['login succeeds'].results[0]).toMatchObject({
      project: 'Chromium',
      status: 'passed',
      errors: [],
    });
    expect(byTitle['login fails with wrong password'].ok).toBe(false);
    expect(byTitle['login fails with wrong password'].results[0]).toMatchObject({
      project: 'Chromium',
      status: 'failed',
    });
    expect(byTitle['login fails with wrong password'].results[0].errors).toEqual([
      "Expected: 'Welcome'\nReceived: 'Login failed'",
    ]);
  });
});

describe('run_tests — command construction', () => {
  beforeEach(() => spawnSyncMock.mockClear());

  it('passes spec, browser, and tag through to the Playwright command', async () => {
    await client.callTool({
      name: 'run_tests',
      arguments: {
        spec: 'test/fixtures/pw-project/tests/homepage.spec.ts',
        browser: 'Chromium',
        tag: '@smoke',
      },
    });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    expect(args).toContain('--project');
    expect(args).toContain('Chromium');
    expect(args).toContain('--grep');
    expect(args).toContain('@smoke');
    expect(args).toContain(homepageFilter);
  });

  it('passes --update-snapshots with the requested mode', async () => {
    await client.callTool({
      name: 'run_tests',
      arguments: { updateSnapshots: 'changed' },
    });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    const i = args.indexOf('--update-snapshots');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe('changed');
  });

  it('omits --update-snapshots when the field is not set', async () => {
    await client.callTool({ name: 'run_tests', arguments: {} });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    expect(args).not.toContain('--update-snapshots');
  });

  it('rejects an invalid updateSnapshots mode at the schema boundary', async () => {
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { updateSnapshots: 'sometimes' as unknown as 'all' },
    });
    expect(result.isError).toBe(true);
  });

  it('passes --headed when headed is true', async () => {
    await client.callTool({ name: 'run_tests', arguments: { headed: true } });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    expect(args).toContain('--headed');
  });

  it('omits --headed when headed is false', async () => {
    await client.callTool({ name: 'run_tests', arguments: { headed: false } });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    expect(args).not.toContain('--headed');
  });

  it('passes --workers with the requested positive integer', async () => {
    await client.callTool({ name: 'run_tests', arguments: { workers: 4 } });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    const i = args.indexOf('--workers');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe('4');
  });

  it('rejects non-positive workers values at the schema boundary', async () => {
    const result = await client.callTool({ name: 'run_tests', arguments: { workers: 0 } });
    expect(result.isError).toBe(true);
  });

  it('passes --retries with zero when retries is 0', async () => {
    // Retries=0 is a meaningful value (disable retries), not a "not set" signal.
    await client.callTool({ name: 'run_tests', arguments: { retries: 0 } });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    const i = args.indexOf('--retries');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe('0');
  });

  it('rejects negative retries values at the schema boundary', async () => {
    const result = await client.callTool({ name: 'run_tests', arguments: { retries: -1 } });
    expect(result.isError).toBe(true);
  });

  it('passes --max-failures with the requested positive integer', async () => {
    await client.callTool({ name: 'run_tests', arguments: { maxFailures: 3 } });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    const i = args.indexOf('--max-failures');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe('3');
  });

  it('rejects non-positive maxFailures values at the schema boundary', async () => {
    const result = await client.callTool({ name: 'run_tests', arguments: { maxFailures: 0 } });
    expect(result.isError).toBe(true);
  });

  it('passes --trace with the requested mode', async () => {
    await client.callTool({
      name: 'run_tests',
      arguments: { trace: 'retain-on-failure' },
    });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    const i = args.indexOf('--trace');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe('retain-on-failure');
  });

  it("passes --trace 'off' when the caller explicitly disables tracing", async () => {
    // 'off' is a truthy string, so `if (trace)` still fires. A regression that
    // changed the conditional to `if (trace && trace !== 'off')` would drop this
    // mode silently — worth a dedicated test against the whole enum surface.
    await client.callTool({ name: 'run_tests', arguments: { trace: 'off' } });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    const i = args.indexOf('--trace');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1]).toBe('off');
  });

  it('rejects an invalid trace mode at the schema boundary', async () => {
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { trace: 'sometimes' as unknown as 'on' },
    });
    expect(result.isError).toBe(true);
  });

  it('combines multiple flags in one call without interfering with each other', async () => {
    // Assert adjacency, not just presence — a regression that pushed the value
    // and flag as one string or reordered them would still pass a .toContain
    // check but fail Playwright at runtime.
    await client.callTool({
      name: 'run_tests',
      arguments: {
        updateSnapshots: 'all',
        headed: true,
        workers: 2,
        retries: 1,
        maxFailures: 5,
        trace: 'on',
      },
    });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    // Guard against a future change that drops a flag entirely — without this,
    // a missing flag would return args[0] ('npx') and produce a confusing
    // "expected 'npx' to be 'all'" failure message instead of pinpointing the
    // flag that went missing.
    const pair = (flag: string) => {
      const i = args.indexOf(flag);
      expect(i, `${flag} not found in args: ${args.join(' ')}`).toBeGreaterThanOrEqual(0);
      return args[i + 1];
    };
    expect(pair('--update-snapshots')).toBe('all');
    expect(args).toContain('--headed');
    expect(pair('--workers')).toBe('2');
    expect(pair('--retries')).toBe('1');
    expect(pair('--max-failures')).toBe('5');
    expect(pair('--trace')).toBe('on');
  });
});

describe('run_tests — edge cases in spawn result', () => {
  afterEach(() => writeDefaultReport());

  it('reports exitCode -1 when spawn result has null status', async () => {
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ status: null }));
    const data = parseRunTestsResult(
      await client.callTool({ name: 'run_tests', arguments: { detail: 'full', format: 'json' } })
    );
    expect(data.exitCode).toBe(-1);
  });

  it('reports unknown status and zero duration for tests with no result attempts', async () => {
    writeCustomReport({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'never ran',
              file: 'tests/x.spec.ts',
              line: 1,
              ok: true,
              tests: [{ projectName: 'Chromium', status: 'expected', results: [] }],
            },
          ],
        },
      ],
      stats: { expected: 1, unexpected: 0, skipped: 0, duration: 0 },
    });
    const data = parseRunTestsResult(
      await client.callTool({ name: 'run_tests', arguments: { detail: 'full', format: 'json' } })
    );
    expect(data.tests[0].results[0]).toMatchObject({
      project: 'Chromium',
      status: 'unknown',
      duration: 0,
      errors: [],
    });
  });

  it('handles spawn result with no stderr field when the report is missing', async () => {
    deleteReport();
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ status: 1 }));
    const result = await client.callTool({ name: 'run_tests', arguments: {} });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toMatch(/stderr:\s*$/);
  });

  it('rejects malformed reporter JSON instead of summarizing unchecked data', async () => {
    writeCustomReport({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'missing ok flag',
              file: 'tests/x.spec.ts',
              line: 1,
              tests: [{ projectName: 'Chromium', status: 'expected', results: [] }],
            },
          ],
        },
      ],
      stats: { expected: 1, unexpected: 0, skipped: 0, duration: 0 },
    });

    const result = await client.callTool({ name: 'run_tests', arguments: {} });

    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('results.json was invalid');
  });
});

// One spec per Playwright outcome. `test.status` is the outcome Playwright
// assigns; the final attempt status alone cannot tell an expected failure from
// a real one, or an unexpected pass from an ordinary pass.
const outcomeStats = { expected: 3, unexpected: 3, flaky: 1, skipped: 1, duration: 9000 };
const outcomeReport = {
  suites: [
    {
      title: 'outcomes.spec.ts',
      file: 'tests/outcomes.spec.ts',
      specs: [
        {
          title: 'passes',
          file: 'tests/outcomes.spec.ts',
          line: 3,
          ok: true,
          tests: [
            {
              projectName: 'Chromium',
              status: 'expected',
              results: [{ status: 'passed', duration: 100, attachments: [] }],
            },
          ],
        },
        {
          title: 'fails',
          file: 'tests/outcomes.spec.ts',
          line: 7,
          ok: false,
          tests: [
            {
              projectName: 'Chromium',
              status: 'unexpected',
              results: [
                {
                  status: 'timedOut',
                  duration: 150,
                  error: { message: 'first attempt timed out' },
                  attachments: [],
                },
                {
                  status: 'failed',
                  duration: 200,
                  error: { message: 'Expected 1 element, received 0' },
                  attachments: [],
                },
              ],
            },
          ],
        },
        {
          title: 'is skipped',
          file: 'tests/outcomes.spec.ts',
          line: 11,
          ok: true,
          tests: [
            {
              projectName: 'Chromium',
              status: 'skipped',
              results: [{ status: 'skipped', duration: 0, attachments: [] }],
            },
          ],
        },
        {
          title: 'fails as expected',
          file: 'tests/outcomes.spec.ts',
          line: 15,
          ok: true,
          tests: [
            {
              projectName: 'Chromium',
              status: 'expected',
              results: [
                {
                  status: 'failed',
                  duration: 300,
                  error: { message: 'marked with test.fail()' },
                  attachments: [],
                },
              ],
            },
          ],
        },
        {
          title: 'passes unexpectedly',
          file: 'tests/outcomes.spec.ts',
          line: 19,
          ok: false,
          tests: [
            {
              projectName: 'Chromium',
              status: 'unexpected',
              results: [{ status: 'passed', duration: 400, attachments: [] }],
            },
          ],
        },
        {
          title: 'recovers on retry',
          file: 'tests/outcomes.spec.ts',
          line: 23,
          ok: true,
          tests: [
            {
              projectName: 'Chromium',
              status: 'flaky',
              results: [
                {
                  status: 'failed',
                  duration: 500,
                  error: { message: 'first attempt failed' },
                  attachments: [],
                },
                {
                  status: 'timedOut',
                  duration: 600,
                  error: { message: 'second attempt timed out' },
                  attachments: [],
                },
                { status: 'passed', duration: 700, attachments: [] },
              ],
            },
          ],
        },
      ],
      suites: [
        {
          title: 'nested group',
          specs: [
            {
              title: 'fails in one project only',
              file: 'tests/outcomes.spec.ts',
              line: 30,
              ok: false,
              tests: [
                {
                  projectName: 'Chromium',
                  status: 'expected',
                  results: [{ status: 'passed', duration: 800, attachments: [] }],
                },
                {
                  projectName: 'Firefox',
                  status: 'unexpected',
                  results: [
                    {
                      status: 'timedOut',
                      duration: 900,
                      error: { message: 'Test timeout of 30000ms exceeded.' },
                      attachments: [],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
  stats: outcomeStats,
};

describe('run_tests — response detail', () => {
  async function runFull() {
    return parseRunTestsResult(
      await client.callTool({ name: 'run_tests', arguments: { detail: 'full', format: 'json' } })
    );
  }

  beforeEach(() => {
    spawnSyncMock.mockClear();
    writeCustomReport(outcomeReport);
  });
  afterEach(() => writeDefaultReport());

  it('returns only exitCode and stats for detail "summary"', async () => {
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ status: 1 }));
    const data = parseRunTestsSummaryResult(
      await client.callTool({ name: 'run_tests', arguments: { detail: 'summary', format: 'json' } })
    );
    expect(data).toEqual({ exitCode: 1, stats: outcomeStats });
  });

  it('defaults to failures detail with every unexpected test and the flaky tests', async () => {
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ status: 1 }));
    const data = parseRunTestsFailuresResult(
      await client.callTool({ name: 'run_tests', arguments: { format: 'json' } })
    );
    expect(data).toEqual({
      exitCode: 1,
      stats: outcomeStats,
      failures: [
        {
          title: 'fails',
          file: 'tests/outcomes.spec.ts',
          line: 7,
          project: 'Chromium',
          status: 'failed',
          error: 'Expected 1 element, received 0',
        },
        {
          title: 'passes unexpectedly',
          file: 'tests/outcomes.spec.ts',
          line: 19,
          project: 'Chromium',
          status: 'passed',
          error: null,
        },
        {
          title: 'fails in one project only',
          file: 'tests/outcomes.spec.ts',
          line: 30,
          project: 'Firefox',
          status: 'timedOut',
          error: 'Test timeout of 30000ms exceeded.',
        },
      ],
      flaky: [
        {
          title: 'recovers on retry',
          file: 'tests/outcomes.spec.ts',
          line: 23,
          project: 'Chromium',
          retries: 2,
        },
      ],
    });
  });

  it.each([false, true])('keeps saved and live failures in sync (reverse=%s)', async (reverse) => {
    const report = structuredClone(outcomeReport);
    const spec = report.suites[0].suites[0].specs[0];
    const [passes, timesOut] = spec.tests;
    const expectedFailure = {
      ...passes,
      projectName: 'expected failure',
      results: [{ status: 'failed', duration: 1, attachments: [] }],
    };
    const secondFailure = { ...timesOut, projectName: 'also times out' };
    spec.tests = [passes, expectedFailure, timesOut, secondFailure];
    if (reverse) spec.tests.reverse();
    // Playwright copies the first project's ok flag into the merged spec.
    spec.ok = !reverse;
    writeCustomReport(report);
    spawnSyncMock
      .mockReturnValueOnce(spawnSyncResult({ status: 1 }))
      .mockReturnValueOnce(spawnSyncResult({ status: 1 }));

    const live = parseRunTestsFailuresResult(
      await client.callTool({ name: 'run_tests', arguments: { format: 'json' } })
    );
    const full = await runFull();
    const inSpec = [
      { title: spec.title, project: 'Firefox', status: 'timedOut' },
      { title: spec.title, project: 'also times out', status: 'timedOut' },
    ];
    if (reverse) inSpec.reverse();
    const expected = [
      { title: 'fails', project: 'Chromium', status: 'failed' },
      { title: 'passes unexpectedly', project: 'Chromium', status: 'passed' },
      ...inSpec,
    ];
    expect(live.failures.map(({ title, project, status }) => ({ title, project, status }))).toEqual(
      expected
    );
    expect(full.tests.find(({ title }) => title === spec.title)?.ok).toBe(false);
    for (const [detail, parse] of [
      ['brief', parseFailedTestsResult],
      ['full', parseFullFailedTestsResult],
    ] as const) {
      const saved = parse(
        await client.callTool({ name: 'get_failed_tests', arguments: { detail, format: 'json' } })
      );
      expect(saved.failedCount).toBe(3);
      expect(
        saved.tests.flatMap(({ title, failures }) =>
          failures.map(({ project, status }) => ({ title, project, status }))
        )
      ).toEqual(expected);
      expect(saved.tests.find(({ title }) => title === spec.title)?.failures).toHaveLength(2);
    }
  });

  it("reports each test's own file and line, while full detail keeps the suite file", async () => {
    const unexpected = (title: string, file: string, line: number) => ({
      title,
      file,
      line,
      ok: false,
      tests: [
        {
          projectName: 'Chromium',
          status: 'unexpected',
          results: [{ status: 'failed', duration: 1, error: { message: 'boom' }, attachments: [] }],
        },
      ],
    });
    writeCustomReport({
      suites: [
        {
          title: 'generated.spec.ts',
          file: 'tests/generated.spec.ts',
          specs: [unexpected('declared by a helper', 'tests/helpers/shared.ts', 42)],
        },
        { title: 'no file', specs: [unexpected('suite has no file', 'tests/orphan.spec.ts', 7)] },
      ],
      stats: { expected: 0, unexpected: 2, skipped: 0, duration: 2 },
    });

    const failures = parseRunTestsFailuresResult(
      await client.callTool({ name: 'run_tests', arguments: { format: 'json' } })
    ).failures;
    expect(failures.map(({ title, file, line }) => ({ title, file, line }))).toEqual([
      { title: 'declared by a helper', file: 'tests/helpers/shared.ts', line: 42 },
      { title: 'suite has no file', file: 'tests/orphan.spec.ts', line: 7 },
    ]);

    const full = await runFull();
    expect(full.tests.map((t) => t.file)).toEqual(['tests/generated.spec.ts', '']);
  });

  it.each(FINAL_ERROR_CASES)(
    'reports the final error for $name in failures and full detail',
    async ({ error, expected }) => {
      writeReportWithFinalError(error);

      const failures = parseRunTestsFailuresResult(
        await client.callTool({ name: 'run_tests', arguments: { format: 'json' } })
      ).failures;
      expect(failures[0].error).toBe(expected);

      const full = await runFull();
      expect(full.tests[0].results[0].errors).toEqual(expected === null ? [] : [expected]);
    }
  );

  it.each(MULTI_ERROR_CASES)(
    'returns every final-attempt error for $name in full detail only',
    async ({ error, errors, plainError, plainErrors }) => {
      writeReportWithFinalErrors(error, errors);

      const failures = parseRunTestsFailuresResult(
        await client.callTool({ name: 'run_tests', arguments: { format: 'json' } })
      ).failures;
      expect(failures[0].error).toBe(plainError);

      const full = await runFull();
      expect(full.tests[0].results[0].errors).toEqual(plainErrors);
    }
  );

  it.each(['message', 'value'])('strips only ANSI codes from error.%s', async (field) => {
    const colored = 'Expected: \x1b[32m2\x1b[39m\n\x1b[2m  Received: \x1b[22m\x1b[31m1\x1b[39m  ';
    const plain = 'Expected: 2\n  Received: 1  ';
    writeReportWithFinalError({ [field]: colored });

    const json = await client.callTool({ name: 'run_tests', arguments: { format: 'json' } });
    expect(parseRunTestsFailuresResult(json).failures[0].error).toBe(plain);
    expect((await runFull()).tests[0].results[0].errors).toEqual([plain]);
  });

  it('falls back to the singular error once in full detail when errors is empty', async () => {
    writeReportWithResults([
      { status: 'failed', duration: 1, error: { value: "'boom'" }, errors: [] },
    ]);
    const full = await runFull();
    expect(full.tests[0].results[0].errors).toEqual(["'boom'"]);
  });

  it('returns only final-attempt errors in full detail', async () => {
    writeReportWithRetriedErrors();
    const full = await runFull();
    expect(full.tests[0].results).toEqual([
      { project: 'Chromium', status: 'timedOut', duration: 1, errors: ['final A', 'final B'] },
    ]);
  });

  it('returns long multiline errors without truncation in full detail', async () => {
    const colored = `\x1b[31m${'x'.repeat(50_000)}\x1b[39m\n${'y'.repeat(50_000)}`;
    const plain = `${'x'.repeat(50_000)}\n${'y'.repeat(50_000)}`;
    writeReportWithFinalErrors(colored, [colored, `${colored}\nsecond`]);
    const full = await runFull();
    expect(full.tests[0].results[0].errors).toEqual([plain, `${plain}\nsecond`]);
  });

  it('returns the same failures response when detail "failures" is explicit', async () => {
    const implicit = await client.callTool({ name: 'run_tests', arguments: {} });
    const explicit = await client.callTool({
      name: 'run_tests',
      arguments: { detail: 'failures' },
    });
    expect(explicit.content).toEqual(implicit.content);
  });

  it('returns an empty failures array and omits flaky for a healthy run', async () => {
    writeCustomReport({
      suites: [{ ...suites[0], specs: [suites[0].specs[0]] }],
      stats: { expected: 1, unexpected: 0, flaky: 0, skipped: 0, duration: 800 },
    });
    const data = parseRunTestsFailuresResult(
      await client.callTool({ name: 'run_tests', arguments: { format: 'json' } })
    );
    expect(data).toEqual({
      exitCode: 0,
      stats: { expected: 1, unexpected: 0, flaky: 0, skipped: 0, duration: 800 },
      failures: [],
    });
    expect(data).not.toHaveProperty('flaky');
  });

  it('returns error messages and failure lists without truncation', async () => {
    const longMessage = 'x'.repeat(50_000);
    const specs = Array.from({ length: 300 }, (_, i) => ({
      title: `failing ${i}`,
      file: 'tests/many.spec.ts',
      line: i + 1,
      ok: false,
      tests: [
        {
          projectName: 'Chromium',
          status: 'unexpected',
          results: [
            { status: 'failed', duration: 1, error: { message: longMessage }, attachments: [] },
          ],
        },
      ],
    }));
    writeCustomReport({
      suites: [{ title: 'many.spec.ts', file: 'tests/many.spec.ts', specs }],
      stats: { expected: 0, unexpected: 300, skipped: 0, duration: 300 },
    });
    const data = parseRunTestsFailuresResult(
      await client.callTool({ name: 'run_tests', arguments: { format: 'json' } })
    );
    expect(data.failures).toHaveLength(300);
    expect(data.failures.every((f) => f.error === longMessage)).toBe(true);
  });

  it('returns the 3.x full response with errors in place of error for detail "full" and pretty true', async () => {
    writeDefaultReport();
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { detail: 'full', format: 'json', pretty: true },
    });
    const previous = {
      exitCode: 0,
      stats,
      tests: [
        {
          title: 'login succeeds',
          file: 'tests/auth.spec.ts',
          ok: true,
          results: [{ project: 'Chromium', status: 'passed', duration: 800, errors: [] }],
        },
        {
          title: 'login fails with wrong password',
          file: 'tests/auth.spec.ts',
          ok: false,
          results: [
            {
              project: 'Chromium',
              status: 'failed',
              duration: 3200,
              errors: ["Expected: 'Welcome'\nReceived: 'Login failed'"],
            },
          ],
        },
      ],
    };
    expect((result.content as TextContent[])[0].text).toBe(JSON.stringify(previous, null, 2));
  });

  it('includes every test and project in full detail', async () => {
    const data = await runFull();
    expect(data.stats).toEqual(outcomeStats);
    expect(data.tests.map((t) => t.title)).toEqual([
      'passes',
      'fails',
      'is skipped',
      'fails as expected',
      'passes unexpectedly',
      'recovers on retry',
      'fails in one project only',
    ]);
    expect(data.tests.at(-1)!.results.map((r) => r.project)).toEqual(['Chromium', 'Firefox']);
  });

  it.each(['summary', 'failures', 'full'] as const)(
    'returns compact JSON and identical pretty JSON on request (%s)',
    async (detail) => {
      const compact = (
        (await client.callTool({ name: 'run_tests', arguments: { detail, format: 'json' } }))
          .content as TextContent[]
      )[0].text;
      const pretty = (
        (
          await client.callTool({
            name: 'run_tests',
            arguments: { detail, format: 'json', pretty: true },
          })
        ).content as TextContent[]
      )[0].text;

      const parsed: unknown = JSON.parse(compact);
      expect(compact).toBe(JSON.stringify(parsed));
      expect(pretty).toBe(JSON.stringify(parsed, null, 2));
      expect(JSON.parse(pretty)).toEqual(parsed);
    }
  );

  it.each([undefined, 'summary', 'failures', 'full'] as const)(
    'returns the same foreground response with wait true and wait omitted (detail %s)',
    async (detail) => {
      const omitted = await client.callTool({ name: 'run_tests', arguments: { detail } });
      const waited = await client.callTool({
        name: 'run_tests',
        arguments: { detail, wait: true },
      });

      expect(waited.isError).toBeFalsy();
      expect(waited.content).toEqual(omitted.content);
    }
  );

  it.each([{}, { wait: true }])(
    'rejects detail "progress" for a foreground run before spawning Playwright (%o)',
    async (args) => {
      const result = await client.callTool({
        name: 'run_tests',
        arguments: { ...args, detail: 'progress' },
      });

      expect(result.isError).toBe(true);
      expect((result.content as TextContent[])[0].text).toBe(
        'ERROR: detail "progress" applies only to background runs (wait: false).'
      );
      expect(spawnSyncMock).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['detail', { detail: 'verbose' }],
    ['pretty', { pretty: 'yes' }],
  ])('rejects an unsupported %s value before spawning Playwright', async (_, args) => {
    const result = await client.callTool({ name: 'run_tests', arguments: args });
    expect(result.isError).toBe(true);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it.each(['summary', 'failures', 'full'] as const)(
    'keeps timeout, missing-report, and invalid-report errors for detail "%s"',
    async (detail) => {
      const timeoutError = Object.assign(new Error('spawnSync npx ETIMEDOUT'), {
        code: 'ETIMEDOUT',
      });
      spawnSyncMock.mockReturnValueOnce(
        spawnSyncResult({ status: null, signal: 'SIGTERM', error: timeoutError })
      );
      const timedOut = await client.callTool({
        name: 'run_tests',
        arguments: { detail, timeout: 1000 },
      });
      expect(timedOut.isError).toBe(true);
      expect((timedOut.content as TextContent[])[0].text).toContain('exceeded the 1000ms timeout');

      deleteReport();
      spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ status: 1, stderr: 'reporter crashed' }));
      const missing = await client.callTool({ name: 'run_tests', arguments: { detail } });
      expect(missing.isError).toBe(true);
      expect((missing.content as TextContent[])[0].text).toContain('results.json was not found');
      expect((missing.content as TextContent[])[0].text).toContain('reporter crashed');

      writeCustomReport({ suites: 'not-an-array', stats: outcomeStats });
      const invalid = await client.callTool({ name: 'run_tests', arguments: { detail } });
      expect(invalid.isError).toBe(true);
      expect((invalid.content as TextContent[])[0].text).toContain('results.json was invalid');
    }
  );
});
