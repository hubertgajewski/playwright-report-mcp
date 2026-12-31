import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { EventEmitter } from 'events';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { PassThrough } from 'stream';
import { fileURLToPath } from 'url';
import { afterAll, beforeAll, expect, vi } from 'vitest';
import { z } from 'zod';
import pkgJson from '../../package.json' with { type: 'json' };
import { loadConfig } from '../../src/config.js';
import { createServer } from '../../src/server.js';
import { stats as fixtureStats, suites as fixtureSuites } from '../fixtures/data.js';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn(),
    // Runs `taskkill` on Windows, which must not get the made-up process IDs of the tests.
    execFile: vi.fn((_file: string, _args: string[], _options: object, done: () => void) => done()),
    spawnSync: vi.fn(() => ({
      pid: 1234,
      output: [null, '', ''],
      stdout: '',
      stderr: '',
      status: 0,
      signal: null,
    })),
  };
});

// The unit tests need no Playwright installation.
export const PLAYWRIGHT_CLI = '/fake/node_modules/@playwright/test/cli.js';
vi.mock('../../src/playwright-cli.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/playwright-cli.js')>()),
  findPlaywrightCli: vi.fn(() => '/fake/node_modules/@playwright/test/cli.js'),
}));

// Foreground commands go through `spawnSyncMock`, so that a test can set the result of a
// call and inspect its arguments. test/playwright-process.test.ts covers the real function.
vi.mock('../../src/playwright-process.js', async (importOriginal) => {
  const { spawnSync } = await import('child_process');
  return {
    ...(await importOriginal<typeof import('../../src/playwright-process.js')>()),
    runPlaywright: async (cmd: string[], cwd: string, timeout: number, env: NodeJS.ProcessEnv) => {
      const result = spawnSync(cmd[0], cmd.slice(1), { cwd, env, timeout, encoding: 'utf8' });
      const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
      return { ...result, timedOut: code === 'ETIMEDOUT' };
    },
  };
});

import { spawn, spawnSync } from 'child_process';
import type { SpawnSyncReturns } from 'child_process';

export const pkg = pkgJson;
export const stats = fixtureStats;

const baseResultsDir = fileURLToPath(new URL('../fixtures/test-results', import.meta.url));
mkdirSync(baseResultsDir, { recursive: true });

export const resultsDir = mkdtempSync(join(baseResultsDir, 'split-'));
export const resultsFile = join(resultsDir, 'results.json');

const attachmentPath = join(resultsDir, 'diagnosis.txt');
writeFileSync(attachmentPath, 'AI diagnosis: Button selector .submit-btn not found in DOM.\n');

export const suites = structuredClone(fixtureSuites);
suites[0].specs[1].tests[0].results[0].attachments = [
  { name: 'diagnosis', contentType: 'text/plain', path: attachmentPath },
];

export const STOP_GRACE_MS_UNDER_TEST = 3_000;
export const ACTIVE_RUN_LIMIT_UNDER_TEST = 4;
export const TRACKED_RUN_LIMIT_UNDER_TEST = 50;
export const TEST_CONFIG = loadConfig({ ...process.env, PW_RESULTS_FILE: resultsFile });
export const ALLOWED_DIRS = TEST_CONFIG.allowedDirs;

export const spawnSyncMock = vi.mocked(spawnSync);
export const spawnMock = vi.mocked(spawn);

export function spawnSyncResult(
  overrides: Partial<SpawnSyncReturns<string>> = {}
): SpawnSyncReturns<string> {
  const stdout = overrides.stdout ?? '';
  const stderr = overrides.stderr ?? '';
  return {
    pid: overrides.pid ?? 1234,
    output: overrides.output ?? [null, stdout, stderr],
    stdout,
    stderr,
    status: overrides.status === undefined ? 0 : overrides.status,
    signal: overrides.signal === undefined ? null : overrides.signal,
    ...(overrides.error ? { error: overrides.error } : {}),
  };
}

type SpawnChildMock = ReturnType<typeof spawn> &
  EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };

export type SpawnControl = {
  child: SpawnChildMock;
  fail: (error: Error) => void;
  finish: (result?: {
    code?: number | null;
    signal?: NodeJS.Signals | null;
    stdout?: string;
    stderr?: string;
  }) => void;
};

let spawnControls: SpawnControl[] = [];
let processKillSpy: ReturnType<typeof vi.spyOn> | null = null;

export function createSpawnControl(
  options: number | { pid?: number; closeOnKill?: boolean } = 4321
): SpawnControl {
  const pid = typeof options === 'number' ? options : (options.pid ?? 4321);
  const closeOnKill = typeof options === 'number' ? true : (options.closeOnKill ?? true);
  const child = new EventEmitter() as SpawnChildMock;
  Object.defineProperty(child, 'pid', { value: pid, configurable: true });
  Object.assign(child, { exitCode: null, signalCode: null });
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  let closed = false;
  const finish: SpawnControl['finish'] = (result = {}) => {
    if (closed) return;
    closed = true;
    if (result.stdout) child.stdout.write(result.stdout);
    if (result.stderr) child.stderr.write(result.stderr);
    child.stdout.end();
    child.stderr.end();
    child.emit('close', result.code ?? 0, result.signal ?? null);
  };

  child.kill = vi.fn((signal: NodeJS.Signals = 'SIGTERM') => {
    if (closeOnKill) finish({ code: null, signal });
    return true;
  });

  return {
    child,
    fail: (error: Error) => child.emit('error', error),
    finish,
  };
}

export function mockProcessGroupSignalFailure() {
  processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw new Error('no such process group');
  });
  return processKillSpy;
}

export function mockNextSpawn(control: SpawnControl): SpawnControl {
  spawnControls.push(control);
  spawnMock.mockReturnValueOnce(control.child);
  return control;
}

export function resetSpawnState() {
  spawnMock.mockReset();
  spawnControls = [];
  processKillSpy?.mockRestore();
  processKillSpy = null;
}

export function cleanupSpawnState() {
  for (const control of spawnControls) control.finish({ code: 0 });
  spawnControls = [];
  processKillSpy?.mockRestore();
  processKillSpy = null;
  vi.useRealTimers();
  writeDefaultReport();
}

export function waitForRunEvents() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function writeDefaultReport() {
  writeFileSync(resultsFile, JSON.stringify({ suites, stats }, null, 2));
}

export function writeCustomReport(report: unknown) {
  writeFileSync(resultsFile, JSON.stringify(report));
}

/**
 * Final-attempt `error` shapes from Playwright's JSON reporter: `message` for a
 * thrown Error, `value` (util.inspect of the thrown value) for anything else.
 */
export const FINAL_ERROR_CASES = [
  {
    name: 'a non-Error throw',
    error: { value: "'something failed'" },
    expected: "'something failed'",
  },
  {
    name: 'both message and value',
    error: { message: 'Expected 1 element, received 0', value: "'ignored'" },
    expected: 'Expected 1 element, received 0',
  },
  { name: 'neither message nor value', error: {}, expected: null },
] as const;

/**
 * Final attempts that record several errors. Playwright's JSON reporter keeps
 * the first as `error` and lists all of them, with code frames, in `errors`.
 * `plainError` and `plainErrors` are the same texts without ANSI codes.
 */
export const MULTI_ERROR_CASES = [
  {
    name: 'a timeout followed by a locator error',
    error: 'Test timeout of 30000ms exceeded.',
    plainError: 'Test timeout of 30000ms exceeded.',
    errors: [
      'Test timeout of 30000ms exceeded.',
      "Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n\x1b[2m  - waiting for getByRole('button', { name: 'Reset editor settings' })\x1b[22m\n\n  4 | test('resets', async ({ page }) => {\n> 5 |   await page.getByRole('button', { name: 'Reset editor settings' }).click();\n    |                                                                     ^\n    at tests/editor.spec.ts:5:69",
    ],
    plainErrors: [
      'Test timeout of 30000ms exceeded.',
      "Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Reset editor settings' })\n\n  4 | test('resets', async ({ page }) => {\n> 5 |   await page.getByRole('button', { name: 'Reset editor settings' }).click();\n    |                                                                     ^\n    at tests/editor.spec.ts:5:69",
    ],
  },
  {
    name: 'two failing soft assertions',
    error:
      'Error: first check\n\n\x1b[2mexpect(\x1b[22m\x1b[31mreceived\x1b[39m\x1b[2m).\x1b[22mtoBe\x1b[2m(\x1b[22m\x1b[32mexpected\x1b[39m\x1b[2m)\x1b[22m\n\nExpected: \x1b[32m2\x1b[39m\nReceived: \x1b[31m1\x1b[39m',
    errors: [
      "Error: first check\n\n\x1b[2mexpect(\x1b[22m\x1b[31mreceived\x1b[39m\x1b[2m).\x1b[22mtoBe\x1b[2m(\x1b[22m\x1b[32mexpected\x1b[39m\x1b[2m)\x1b[22m\n\nExpected: \x1b[32m2\x1b[39m\nReceived: \x1b[31m1\x1b[39m\n\n> 3 |   expect.soft(1, 'first check').toBe(2);\n    |                                 ^\n    at tests/soft.spec.js:3:33",
      "Error: second check\n\n\x1b[2mexpect(\x1b[22m\x1b[31mreceived\x1b[39m\x1b[2m).\x1b[22mtoBe\x1b[2m(\x1b[22m\x1b[32mexpected\x1b[39m\x1b[2m)\x1b[22m\n\nExpected: \x1b[32m3\x1b[39m\nReceived: \x1b[31m2\x1b[39m\n\n> 4 |   expect.soft(2, 'second check').toBe(3);\n    |                                  ^\n    at tests/soft.spec.js:4:34",
    ],
    plainError: 'Error: first check\n\nexpect(received).toBe(expected)\n\nExpected: 2\nReceived: 1',
    plainErrors: [
      "Error: first check\n\nexpect(received).toBe(expected)\n\nExpected: 2\nReceived: 1\n\n> 3 |   expect.soft(1, 'first check').toBe(2);\n    |                                 ^\n    at tests/soft.spec.js:3:33",
      "Error: second check\n\nexpect(received).toBe(expected)\n\nExpected: 3\nReceived: 2\n\n> 4 |   expect.soft(2, 'second check').toBe(3);\n    |                                  ^\n    at tests/soft.spec.js:4:34",
    ],
  },
] as const;

/** Writes a report with one unexpected test whose attempts, oldest first, are `results`. */
export function writeReportWithResults(results: Array<Record<string, unknown>>) {
  writeCustomReport({
    suites: [
      {
        title: 'throws.spec.ts',
        file: 'tests/throws.spec.ts',
        specs: [
          {
            title: 'throws',
            file: 'tests/throws.spec.ts',
            line: 3,
            ok: false,
            tests: [
              {
                projectName: 'Chromium',
                status: 'unexpected',
                results: results.map((result) => ({ attachments: [], ...result })),
              },
            ],
          },
        ],
      },
    ],
    stats: { expected: 0, unexpected: 1, skipped: 0, duration: results.length },
  });
}

/** Writes a report with one unexpected failing test whose final attempt carries `error`. */
export function writeReportWithFinalError(error: Record<string, string>) {
  writeReportWithResults([{ status: 'failed', duration: 1, error }]);
}

/** Writes a report with one unexpected failing test whose final attempt records `errors`. */
export function writeReportWithFinalErrors(error: string, errors: readonly string[]) {
  writeReportWithResults([
    {
      status: 'failed',
      duration: 1,
      error: { message: error },
      errors: errors.map((message) => ({ message })),
    },
  ]);
}

/**
 * Writes a report whose earlier attempt recorded `first attempt A` and `B`, and
 * whose final `timedOut` attempt recorded `final A` and `final B`.
 */
export function writeReportWithRetriedErrors() {
  writeReportWithResults([
    {
      status: 'failed',
      duration: 1,
      error: { message: 'first attempt A' },
      errors: [{ message: 'first attempt A' }, { message: 'first attempt B' }],
    },
    {
      status: 'timedOut',
      duration: 1,
      error: { message: 'final A' },
      errors: [{ message: 'final A' }, { message: 'final B' }],
    },
  ]);
}

export function markReportUpdatedAfter(startedAt: string) {
  const startedAtMs = Date.parse(startedAt);
  if (Number.isNaN(startedAtMs)) throw new Error(`Invalid startedAt timestamp: ${startedAt}`);
  const updatedAt = new Date(startedAtMs + 1000);
  utimesSync(resultsFile, updatedAt, updatedAt);
}

export function markReportUpdatedBefore(startedAt: string) {
  const startedAtMs = Date.parse(startedAt);
  if (Number.isNaN(startedAtMs)) throw new Error(`Invalid startedAt timestamp: ${startedAt}`);
  const updatedAt = new Date(startedAtMs - 1000);
  utimesSync(resultsFile, updatedAt, updatedAt);
}

export function deleteReport() {
  try {
    unlinkSync(resultsFile);
  } catch {
    // already gone
  }
}

export function trySymlink(target: string, path: string): boolean {
  try {
    symlinkSync(target, path);
    return true;
  } catch {
    return false;
  }
}

export let client: Client;

export async function connectMcpClient(config: ReturnType<typeof loadConfig>): Promise<Client> {
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await createServer({ config }).connect(serverTransport);
  const connected = new Client({ name: 'test-client', version: '1.0.0' });
  await connected.connect(clientTransport);
  return connected;
}

export function setupMcpClient() {
  beforeAll(async () => {
    writeDefaultReport();
    client = await connectMcpClient(TEST_CONFIG);
  });

  afterAll(async () => {
    await client.close();
    rmSync(resultsDir, { recursive: true, force: true });
  });
}

export type TextContent = { type: 'text'; text: string };

const ToolStatsSchema = z.object({
  expected: z.number(),
  unexpected: z.number(),
  flaky: z.number().optional(),
  skipped: z.number(),
  duration: z.number(),
});

const ResultsFileStatusSchema = z.object({
  path: z.string(),
  exists: z.boolean(),
  mtimeMs: z.number().nullable(),
  size: z.number().nullable(),
  updatedAfterStart: z.boolean().nullable(),
});

const ProgressSchema = z.object({
  current: z.number().nullable(),
  total: z.number().nullable(),
});

const RunCommandSchema = z.object({
  executable: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
});

const RunStatusResultSchema = z.object({
  runId: z.string().nullable(),
  state: z.string(),
  tracking: z.boolean(),
  pid: z.number().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  elapsedMs: z.number(),
  timeoutMs: z.number().nullable(),
  command: RunCommandSchema.nullable(),
  envKeys: z.array(z.string()).optional(),
  progress: ProgressSchema,
  exitCode: z.number().nullable(),
  signal: z.string().nullable(),
  error: z.string().nullable(),
  resultsFile: ResultsFileStatusSchema,
  stats: ToolStatsSchema.nullable(),
});

const TrackedRunStatusResultSchema = RunStatusResultSchema.extend({
  runId: z.string(),
  startedAt: z.string(),
  command: RunCommandSchema,
});

const ProgressRunStatusResultSchema = z
  .object({
    runId: z.string().nullable(),
    state: z.string(),
    elapsedMs: z.number(),
    progress: ProgressSchema,
    exitCode: z.number().nullable(),
    signal: z.string().optional(),
    error: z.string().nullable(),
    stats: ToolStatsSchema.nullable(),
  })
  .strict();

const RunTestsResultSchema = z.object({
  exitCode: z.number(),
  stats: ToolStatsSchema,
  tests: z.array(
    z.object({
      title: z.string(),
      file: z.string(),
      ok: z.boolean(),
      results: z.array(
        z
          .object({
            project: z.string(),
            status: z.string(),
            duration: z.number(),
            errors: z.array(z.string()),
          })
          .strict()
      ),
    })
  ),
});

const RunTestsSummaryResultSchema = z
  .object({
    exitCode: z.number(),
    stats: ToolStatsSchema,
  })
  .strict();

const RunTestsTestRefSchema = z.object({
  title: z.string(),
  file: z.string(),
  line: z.number(),
  project: z.string(),
});

const RunTestsFailuresResultSchema = RunTestsSummaryResultSchema.extend({
  failures: z.array(
    RunTestsTestRefSchema.extend({ status: z.string(), error: z.string().nullable() }).strict()
  ),
  flaky: z.array(RunTestsTestRefSchema.extend({ retries: z.number() }).strict()).optional(),
});

const FailedTestBaseSchema = z.object({
  project: z.string(),
  status: z.string(),
  attachments: z.array(
    z.object({
      name: z.string(),
      path: z.string().optional(),
    })
  ),
});

function failedTestsResultSchema<T extends z.ZodType>(failure: T) {
  return z.object({
    failedCount: z.number(),
    tests: z.array(z.object({ title: z.string(), file: z.string(), failures: z.array(failure) })),
  });
}

const FailedTestsResultSchema = failedTestsResultSchema(
  FailedTestBaseSchema.extend({ error: z.string().nullable() }).strict()
);

const FullFailedTestsResultSchema = failedTestsResultSchema(
  FailedTestBaseSchema.extend({ errors: z.array(z.string()) }).strict()
);

const AttachmentResultSchema = z.object({
  testTitle: z.string(),
  project: z.string(),
  file: z.string(),
  attachmentName: z.string(),
  content: z.string(),
});

const ListTestsResultSchema = z.object({
  count: z.number(),
  tests: z.array(
    z.object({
      title: z.string(),
      file: z.string(),
      suites: z.array(z.string()),
      tags: z.array(z.string()),
    })
  ),
});

export type RunStatusResult = z.infer<typeof RunStatusResultSchema>;
export type TrackedRunStatusResult = z.infer<typeof TrackedRunStatusResultSchema>;
export type ProgressRunStatusResult = z.infer<typeof ProgressRunStatusResultSchema>;
export type RunTestsResult = z.infer<typeof RunTestsResultSchema>;
export type RunTestsSummaryResult = z.infer<typeof RunTestsSummaryResultSchema>;
export type RunTestsFailuresResult = z.infer<typeof RunTestsFailuresResultSchema>;
export type FailedTestsResult = z.infer<typeof FailedTestsResultSchema>;
export type FullFailedTestsResult = z.infer<typeof FullFailedTestsResultSchema>;
export type AttachmentResult = z.infer<typeof AttachmentResultSchema>;
export type ListTestsResult = z.infer<typeof ListTestsResultSchema>;

function parseToolResult<T>(
  result: Awaited<ReturnType<Client['callTool']>>,
  schema: z.ZodType<T>
): T {
  expect(result.isError).toBeFalsy();
  const text = (result.content as TextContent[])[0].text;
  const parsed: unknown = JSON.parse(text);
  return schema.parse(parsed);
}

export function parseRunStatusResult(result: Awaited<ReturnType<Client['callTool']>>) {
  return parseToolResult(result, RunStatusResultSchema);
}

export function parseTrackedRunStatusResult(result: Awaited<ReturnType<Client['callTool']>>) {
  return parseToolResult(result, TrackedRunStatusResultSchema);
}

export function parseProgressRunStatusResult(result: Awaited<ReturnType<Client['callTool']>>) {
  return parseToolResult(result, ProgressRunStatusResultSchema);
}

export function parseRunTestsResult(result: Awaited<ReturnType<Client['callTool']>>) {
  return parseToolResult(result, RunTestsResultSchema);
}

export function parseRunTestsSummaryResult(result: Awaited<ReturnType<Client['callTool']>>) {
  return parseToolResult(result, RunTestsSummaryResultSchema);
}

export function parseRunTestsFailuresResult(result: Awaited<ReturnType<Client['callTool']>>) {
  return parseToolResult(result, RunTestsFailuresResultSchema);
}

export function parseFailedTestsResult(result: Awaited<ReturnType<Client['callTool']>>) {
  return parseToolResult(result, FailedTestsResultSchema);
}

export function parseFullFailedTestsResult(result: Awaited<ReturnType<Client['callTool']>>) {
  return parseToolResult(result, FullFailedTestsResultSchema);
}

export function parseAttachmentResult(result: Awaited<ReturnType<Client['callTool']>>) {
  return parseToolResult(result, AttachmentResultSchema);
}

export function parseListTestsResult(result: Awaited<ReturnType<Client['callTool']>>) {
  return parseToolResult(result, ListTestsResultSchema);
}
