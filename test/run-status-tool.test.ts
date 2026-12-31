import {
  ACTIVE_RUN_LIMIT_UNDER_TEST,
  KILL_ESCALATION_MS_UNDER_TEST,
  PLAYWRIGHT_CLI,
  TRACKED_RUN_LIMIT_UNDER_TEST,
  cleanupSpawnState,
  client,
  createSpawnControl,
  deleteReport,
  markReportUpdatedAfter,
  markReportUpdatedBefore,
  mockNextSpawn,
  mockProcessGroupSignalFailure,
  mockProcessGroupSignalSuccess,
  parseProgressRunStatusResult,
  parseRunStatusResult,
  parseTrackedRunStatusResult,
  resetSpawnState,
  setupMcpClient,
  spawnMock,
  stats,
  suites,
  waitForRunEvents,
  writeCustomReport,
  writeDefaultReport,
} from './helpers/mcp.js';
import type { TextContent } from './helpers/mcp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProgressReporter from '../src/progress-reporter.js';

setupMcpClient();

const PROGRESS_FIELDS = ['runId', 'state', 'elapsedMs', 'progress', 'exitCode', 'error', 'stats'];

async function poll(args: Record<string, unknown>) {
  const result = await client.callTool({
    name: 'get_run_status',
    arguments: { ...args, format: 'json' },
  });
  expect(result.isError).toBeFalsy();
  return JSON.parse((result.content as TextContent[])[0].text) as Record<string, unknown>;
}

describe('run_tests — non-blocking status polling', () => {
  beforeEach(() => {
    resetSpawnState();
  });

  afterEach(() => {
    cleanupSpawnState();
  });

  it('starts a run without waiting and returns a stable runId', async () => {
    const run = mockNextSpawn(createSpawnControl());

    const data = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    expect(data.runId).toMatch(/^run-/);
    expect(data.state).toBe('running');
    expect(data.pid).toBe(4321);
    expect(data.progress).toEqual({ current: null, total: null });
    expect(data).not.toHaveProperty('stdoutTail');
    expect(data).not.toHaveProperty('stderrTail');
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(run.child.kill).not.toHaveBeenCalled();
  });

  it('reports the status of an active run with command metadata and results.json state', async () => {
    writeDefaultReport();
    mockNextSpawn(createSpawnControl(9876));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', tag: '@smoke', format: 'json' },
      })
    );
    markReportUpdatedBefore(started.startedAt);

    const status = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { detail: 'full', runId: started.runId, format: 'json' },
      })
    );

    expect(status).toMatchObject({
      runId: started.runId,
      state: 'running',
      pid: 9876,
      exitCode: null,
      signal: null,
      error: null,
    });
    expect(status.command.args).toContain('--grep');
    expect(status.command.args).toContain('@smoke');
    expect(status.resultsFile.exists).toBe(true);
    expect(status.resultsFile.updatedAfterStart).toBe(false);
    expect(status.resultsFile.mtimeMs).toEqual(expect.any(Number));
    expect(status.stats).toBeNull();
    expect(status.progress).toEqual({ current: null, total: null });
    expect(status).not.toHaveProperty('stdoutTail');
    expect(status).not.toHaveProperty('stderrTail');
    expect(status.elapsedMs).toEqual(expect.any(Number));
  });

  it('reports compact numeric progress parsed from Playwright stdout', async () => {
    const run = mockNextSpawn(createSpawnControl(1357));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    run.child.stdout.write('Running 662 tests using 4 workers\n');
    run.child.stdout.write('[12/662] [Chromium] › tests/navigation.spec.ts:13:3 › / title\n');
    run.child.stdout.write('[528/662] [Firefox] › tests/forms.spec.ts:9:1 › form works\n');
    run.child.stderr.write('warning that should not be retained');

    const status = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: started.runId, format: 'json' },
      })
    );

    expect(status.progress).toEqual({ current: 528, total: 662 });
    expect(status).not.toHaveProperty('stdoutTail');
    expect(status).not.toHaveProperty('stderrTail');
    expect(JSON.stringify(status)).not.toContain('warning that should not be retained');
  });

  it('parses progress markers split across stdout chunks', async () => {
    const run = mockNextSpawn(createSpawnControl(1357));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    run.child.stdout.write('Running 662 tests using 4 workers\n[52');
    run.child.stdout.write('8/662] [Firefox] › tests/forms.spec.ts:9:1 › form works\n');

    const status = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: started.runId, format: 'json' },
      })
    );

    expect(status.progress).toEqual({ current: 528, total: 662 });
    expect(JSON.stringify(status)).not.toContain('Running 662 tests');
  });

  it('accepts spaces in unnamed project locations without matching across lines', async () => {
    const run = mockNextSpawn(createSpawnControl());
    const { runId } = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    run.child.stdout.write('[2/3] unrelated log\nexample.spec.ts:1:1\n');
    run.child.stdout.write('[1/3] my tests/example case.spec.ts:9:1 › title\n');

    const status = parseProgressRunStatusResult(
      await client.callTool({ name: 'get_run_status', arguments: { runId, format: 'json' } })
    );
    expect(status.progress).toEqual({ current: 1, total: 3 });
  });

  it('ignores setup timestamps and log levels that resemble line progress', async () => {
    const run = mockNextSpawn(createSpawnControl());
    const { runId } = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    run.child.stdout.write('[1/3] Seeding users at 10:00:01\n[2/3] [INFO] Ready\n');
    const status = parseProgressRunStatusResult(
      await client.callTool({ name: 'get_run_status', arguments: { runId, format: 'json' } })
    );
    expect(status.progress).toEqual({ current: null, total: null });
  });

  it('lets the reporter replace a conflicting stdout total and continue advancing', async () => {
    const run = mockNextSpawn(createSpawnControl());
    const { runId } = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );
    const poll = async () =>
      parseProgressRunStatusResult(
        await client.callTool({ name: 'get_run_status', arguments: { runId, format: 'json' } })
      );

    run.child.stdout.write('[1/3] example.spec.ts:1:1 › stray output\n');
    expect((await poll()).progress).toEqual({ current: 1, total: 3 });
    run.child.stderr.write(`${runId}[0/2]\n`);
    expect((await poll()).progress).toEqual({ current: 0, total: 2 });
    run.child.stderr.write(`${runId}[1/2]\n${runId}[2/3]\n`);
    expect((await poll()).progress).toEqual({ current: 1, total: 2 });
  });

  it('keeps progress monotonic when the reporter arrives after line output', async () => {
    const run = mockNextSpawn(createSpawnControl());
    const { runId } = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );
    const poll = async () =>
      parseProgressRunStatusResult(
        await client.callTool({ name: 'get_run_status', arguments: { runId, format: 'json' } })
      );

    run.child.stdout.write('[1/3] example.spec.ts:9:1 › title\n');
    expect((await poll()).progress).toEqual({ current: 1, total: 3 });
    run.child.stderr.write(`${runId}[0/3]\n`);
    expect((await poll()).progress).toEqual({ current: 1, total: 3 });
    run.child.stdout.write('[3/3] example.spec.ts:9:1 › retry\n');
    expect((await poll()).progress).toEqual({ current: 1, total: 3 });
    run.child.stderr.write(`${runId}[1/3]\n${runId}[2/3]\n`);
    expect((await poll()).progress).toEqual({ current: 2, total: 3 });
  });

  it('counts each test ID only once even when a worker retries before the next test', () => {
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.stubEnv('PW_MCP_RUN_ID', 'run-example');
    try {
      const reporter = new ProgressReporter();
      const tests = [{ id: 'one' }, { id: 'two' }, { id: 'three' }];
      reporter.onBegin({}, { allTests: () => tests });
      reporter.onTestBegin(tests[0]);
      reporter.onTestBegin(tests[1]);
      reporter.onTestBegin({ id: 'one' });
      expect(write).toHaveBeenCalledTimes(3);
      expect(write).toHaveBeenLastCalledWith('run-example[2/3]\n');
      reporter.onTestBegin(tests[2]);
      expect(write).toHaveBeenLastCalledWith('run-example[3/3]\n');
    } finally {
      write.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('accepts only this run’s progress and ignores retry markers and unrelated output', async () => {
    const run = mockNextSpawn(createSpawnControl());
    const { runId } = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );
    const poll = async () =>
      parseProgressRunStatusResult(
        await client.callTool({ name: 'get_run_status', arguments: { runId, format: 'json' } })
      );

    run.child.stdout.write('Log message [3/4]\n');
    run.child.stderr.write(`run-other[2/3]\n${runId}[4/3]\n${runId}[0/`);
    expect((await poll()).progress).toEqual({ current: null, total: null });
    run.child.stderr.write('3]\n');
    expect((await poll()).progress).toEqual({ current: 0, total: 3 });
    run.child.stderr.write(`${runId}[1/3]\n${runId}[2/3]\n`);
    run.child.stdout.write('[3/3] [Chromium] › tests/forms.spec.ts:9:1 › retry\n');
    run.child.stderr.write(`${runId}[1/3]\n${runId}[3/4]\n`);
    const status = await poll();
    expect(status.progress).toEqual({ current: 2, total: 3 });
    expect(JSON.stringify(status)).not.toContain('forms.spec.ts');
  });

  it('preserves an existing additional Playwright reporter', async () => {
    vi.stubEnv('PW_TEST_REPORTER', './custom.js');
    try {
      mockNextSpawn(createSpawnControl());
      await client.callTool({ name: 'run_tests', arguments: { wait: false } });
      expect(spawnMock.mock.calls[0][2]).toMatchObject({
        env: { PW_TEST_REPORTER: './custom.js' },
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reports live stats for a running run after results.json is updated', async () => {
    const liveStats = { expected: 3, unexpected: 1, skipped: 0, duration: 321 };
    mockNextSpawn(createSpawnControl(1357));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    writeCustomReport({ suites, stats: liveStats });
    markReportUpdatedAfter(started.startedAt);

    const status = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { detail: 'full', runId: started.runId, format: 'json' },
      })
    );

    expect(status.state).toBe('running');
    expect(status.resultsFile.updatedAfterStart).toBe(true);
    expect(status.stats).toEqual(liveStats);
  });

  it('caches live stats while the results.json mtime is unchanged', async () => {
    const liveStats = { expected: 3, unexpected: 1, skipped: 0, duration: 321 };
    mockNextSpawn(createSpawnControl(1357));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    writeCustomReport({ suites, stats: liveStats });
    markReportUpdatedAfter(started.startedAt);
    const firstStatus = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: started.runId, format: 'json' },
      })
    );

    writeCustomReport({ suites: [], stats: { expected: 0 } });
    markReportUpdatedAfter(started.startedAt);
    const secondStatus = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: started.runId, format: 'json' },
      })
    );

    expect(firstStatus.stats).toEqual(liveStats);
    expect(secondStatus.stats).toEqual(liveStats);
  });

  it('uses the latest tracked run for the working directory when runId is omitted', async () => {
    mockNextSpawn(createSpawnControl(2468));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    const status = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { detail: 'full', format: 'json' },
      })
    );

    expect(status.runId).toBe(started.runId);
    expect(status.state).toBe('running');
    expect(status.pid).toBe(2468);
  });

  it('uses insertion order to select the latest run when two runs start in the same millisecond', async () => {
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    try {
      const first = mockNextSpawn(createSpawnControl(1111));
      const firstStarted = parseTrackedRunStatusResult(
        await client.callTool({
          name: 'run_tests',
          arguments: { wait: false, detail: 'full', format: 'json' },
        })
      );
      first.finish({ code: 0 });

      mockNextSpawn(createSpawnControl(2222));
      const secondStarted = parseTrackedRunStatusResult(
        await client.callTool({
          name: 'run_tests',
          arguments: { wait: false, detail: 'full', format: 'json' },
        })
      );

      const status = parseTrackedRunStatusResult(
        await client.callTool({
          name: 'get_run_status',
          arguments: { detail: 'full', format: 'json' },
        })
      );

      expect(firstStarted.runId).not.toBe(secondStarted.runId);
      expect(status.runId).toBe(secondStarted.runId);
      expect(status.pid).toBe(2222);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it('returns idle status when runId is omitted and no run is tracked for the working directory', async () => {
    const status = parseRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { detail: 'full', workingDirectory: 'test/fixtures/pw-project', format: 'json' },
      })
    );

    expect(status).toMatchObject({
      runId: null,
      state: 'idle',
      tracking: false,
      pid: null,
      command: null,
      exitCode: null,
      signal: null,
      error: null,
    });
    expect(status.resultsFile.exists).toEqual(expect.any(Boolean));
  });

  it('reports terminal failed status with compact progress and parsed stats', async () => {
    const run = mockNextSpawn(createSpawnControl());
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    writeDefaultReport();
    markReportUpdatedAfter(started.startedAt);
    run.finish({ code: 1, stderr: 'one test failed' });
    await waitForRunEvents();

    const status = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { detail: 'full', runId: started.runId, format: 'json' },
      })
    );
    expect(status).toMatchObject({
      runId: started.runId,
      state: 'failed',
      exitCode: 1,
      signal: null,
      stats,
      progress: { current: 2, total: 2 },
    });
    expect(status).not.toHaveProperty('stdoutTail');
    expect(status).not.toHaveProperty('stderrTail');
    expect(JSON.stringify(status)).not.toContain('one test failed');
    expect(status.completedAt).toEqual(expect.any(String));
  });

  it('includes flaky tests when deriving terminal progress from stats', async () => {
    const flakyStats = { expected: 1, unexpected: 0, flaky: 1, skipped: 1, duration: 4000 };
    const run = mockNextSpawn(createSpawnControl());
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    writeCustomReport({ suites, stats: flakyStats });
    markReportUpdatedAfter(started.startedAt);
    run.finish({ code: 0 });
    await waitForRunEvents();

    const status = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: started.runId, format: 'json' },
      })
    );

    expect(status.stats).toEqual(flakyStats);
    expect(status.progress).toEqual({ current: 3, total: 3 });
  });

  it('keeps report stats isolated to the run that produced them', async () => {
    const firstStats = { expected: 11, unexpected: 0, skipped: 0, duration: 110 };
    const secondStats = { expected: 22, unexpected: 1, skipped: 0, duration: 220 };

    const first = mockNextSpawn(createSpawnControl(1111));
    const firstStarted = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );
    writeCustomReport({ suites, stats: firstStats });
    markReportUpdatedAfter(firstStarted.startedAt);
    first.finish({ code: 0 });
    await waitForRunEvents();

    const second = mockNextSpawn(createSpawnControl(2222));
    const secondStarted = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );
    writeCustomReport({ suites, stats: secondStats });
    markReportUpdatedAfter(secondStarted.startedAt);
    second.finish({ code: 0 });
    await waitForRunEvents();

    const firstStatus = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: firstStarted.runId, format: 'json' },
      })
    );
    const secondStatus = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: secondStarted.runId, format: 'json' },
      })
    );

    expect(firstStatus.stats).toEqual(firstStats);
    expect(secondStatus.stats).toEqual(secondStats);
  });

  it('reports timeout status after killing a long-running process', async () => {
    vi.useFakeTimers();
    mockProcessGroupSignalFailure();
    const run = mockNextSpawn(createSpawnControl());
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', timeout: 1, format: 'json' },
      })
    );

    await vi.advanceTimersByTimeAsync(1);

    const status = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: started.runId, format: 'json' },
      })
    );
    expect(status.state).toBe('timedOut');
    expect(status.signal).toBe('SIGTERM');
    expect(status.error).toContain('exceeded the 1ms timeout');
    expect(run.child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('escalates a timed-out run to SIGKILL when SIGTERM does not close the process', async () => {
    vi.useFakeTimers();
    const killSpy = mockProcessGroupSignalFailure();
    const run = mockNextSpawn(createSpawnControl({ closeOnKill: false }));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', timeout: 1, format: 'json' },
      })
    );

    await vi.advanceTimersByTimeAsync(1);
    expect(run.child.kill).toHaveBeenCalledWith('SIGTERM');

    await vi.advanceTimersByTimeAsync(KILL_ESCALATION_MS_UNDER_TEST);

    const status = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { detail: 'full', runId: started.runId, format: 'json' },
      })
    );
    expect(run.child.kill).toHaveBeenCalledWith('SIGKILL');
    if (process.platform !== 'win32') {
      expect(killSpy).toHaveBeenCalledWith(-4321, 'SIGTERM');
      expect(killSpy).toHaveBeenCalledWith(-4321, 'SIGKILL');
    }
    expect(status.state).toBe('running');
    expect(status.signal).toBe('SIGKILL');
    expect(status.completedAt).toBeNull();
    expect(status.error).toContain('exceeded the 1ms timeout');

    run.finish({ code: null, signal: 'SIGKILL' });
    const closedStatus = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { detail: 'full', runId: started.runId, format: 'json' },
      })
    );
    expect(closedStatus.state).toBe('timedOut');
    expect(closedStatus.completedAt).toEqual(expect.any(String));
  });

  it('preserves timeout status when the child emits an error after timeout', async () => {
    vi.useFakeTimers();
    mockProcessGroupSignalFailure();
    const run = mockNextSpawn(createSpawnControl({ closeOnKill: false }));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', timeout: 1, format: 'json' },
      })
    );

    await vi.advanceTimersByTimeAsync(1);
    run.fail(new Error('post-timeout process error'));

    const status = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { detail: 'full', runId: started.runId, format: 'json' },
      })
    );
    expect(status.state).toBe('timedOut');
    expect(status.error).toContain('exceeded the 1ms timeout');
    expect(status.error).not.toContain('post-timeout process error');
    expect(status.completedAt).toEqual(expect.any(String));
  });

  it('signals the process group instead of the direct child when the group signal succeeds', async () => {
    vi.useFakeTimers();
    const killSpy = mockProcessGroupSignalSuccess();
    const run = mockNextSpawn(createSpawnControl({ closeOnKill: false }));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', timeout: 1, format: 'json' },
      })
    );
    expect(spawnMock.mock.calls[0][2]).toMatchObject({
      detached: process.platform !== 'win32',
    });

    await vi.advanceTimersByTimeAsync(1);

    if (process.platform === 'win32') {
      expect(run.child.kill).toHaveBeenCalledWith('SIGTERM');
    } else {
      expect(killSpy).toHaveBeenCalledWith(-4321, 'SIGTERM');
      expect(run.child.kill).not.toHaveBeenCalled();
    }

    run.finish({ code: null, signal: 'SIGTERM' });
    const status = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: started.runId, format: 'json' },
      })
    );
    expect(status.state).toBe('timedOut');
    expect(status.signal).toBe('SIGTERM');

    await vi.advanceTimersByTimeAsync(KILL_ESCALATION_MS_UNDER_TEST);
    if (process.platform === 'win32') {
      expect(run.child.kill).not.toHaveBeenCalledWith('SIGKILL');
    } else {
      expect(killSpy).toHaveBeenCalledWith(-4321, 'SIGKILL');
    }
  });

  it('reports spawn failure status', async () => {
    deleteReport();
    const run = mockNextSpawn(createSpawnControl());
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    run.fail(new Error('ENOENT'));
    await waitForRunEvents();

    const status = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: started.runId, format: 'json' },
      })
    );
    expect(status.state).toBe('failed');
    expect(status.error).toContain('Failed to spawn Playwright');
    expect(status.error).toContain('ENOENT');
    expect(status.progress).toEqual({ current: null, total: null });
    expect(status).not.toHaveProperty('stdoutTail');
    expect(status).not.toHaveProperty('stderrTail');
  });

  it('reports synchronous spawn exceptions as failed tracked runs', async () => {
    spawnMock.mockImplementationOnce(() => {
      throw new Error('spawn threw');
    });

    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );
    const status = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: started.runId, format: 'json' },
      })
    );

    expect(status.state).toBe('failed');
    expect(status.error).toContain('spawn threw');
  });

  it('reports a completed run with missing results.json without reading stale data', async () => {
    deleteReport();
    const run = mockNextSpawn(createSpawnControl());
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    run.finish({ code: 0 });
    await waitForRunEvents();

    const status = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { detail: 'full', runId: started.runId, format: 'json' },
      })
    );
    expect(status.state).toBe('completed');
    expect(status.resultsFile.exists).toBe(false);
    expect(status.resultsFile.mtimeMs).toBeNull();
    expect(status.stats).toBeNull();
  });

  it('returns a structured error for an unknown runId', async () => {
    const result = await client.callTool({
      name: 'get_run_status',
      arguments: { runId: 'run-does-not-exist' },
    });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('Unknown runId');
  });

  it('rejects starting a second tracked run in the same working directory while one is active', async () => {
    mockNextSpawn(createSpawnControl(1111));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    const result = await client.callTool({ name: 'run_tests', arguments: { wait: false } });

    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('already running');
    expect((result.content as TextContent[])[0].text).toContain(started.runId);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('keeps a timed-out process active until timeout cleanup completes', async () => {
    vi.useFakeTimers();
    mockProcessGroupSignalFailure();
    mockNextSpawn(createSpawnControl({ closeOnKill: false }));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', timeout: 1, format: 'json' },
      })
    );
    await vi.advanceTimersByTimeAsync(1);

    const result = await client.callTool({ name: 'run_tests', arguments: { wait: false } });

    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('already running');
    expect((result.content as TextContent[])[0].text).toContain(started.runId);
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('requires a supplied workingDirectory to match the requested runId', async () => {
    mockNextSpawn(createSpawnControl());
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    const result = await client.callTool({
      name: 'get_run_status',
      arguments: { runId: started.runId, workingDirectory: 'test/fixtures/pw-project' },
    });

    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('does not match');
  });

  it('validates supplied workingDirectory before matching it to a runId', async () => {
    mockNextSpawn(createSpawnControl());
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    const result = await client.callTool({
      name: 'get_run_status',
      arguments: { runId: started.runId, workingDirectory: 'test/fixtures/does-not-exist' },
    });

    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('does not exist');
  });

  it('accepts runId with a matching supplied workingDirectory', async () => {
    mockNextSpawn(createSpawnControl(7777));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', format: 'json' },
      })
    );

    const status = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { detail: 'full', runId: started.runId, workingDirectory: '.', format: 'json' },
      })
    );

    expect(status.runId).toBe(started.runId);
    expect(status.pid).toBe(7777);
  });

  it('evicts old terminal runs after the tracked run limit', async () => {
    let firstRunId = '';
    let lastRunId = '';
    for (let i = 0; i < TRACKED_RUN_LIMIT_UNDER_TEST + 1; i++) {
      const run = mockNextSpawn(createSpawnControl(5_000 + i));
      const started = parseTrackedRunStatusResult(
        await client.callTool({
          name: 'run_tests',
          arguments: { wait: false, detail: 'full', format: 'json' },
        })
      );
      if (i === 0) firstRunId = started.runId;
      lastRunId = started.runId;
      run.finish({ code: 0 });
      await waitForRunEvents();
    }

    const result = await client.callTool({
      name: 'get_run_status',
      arguments: { runId: firstRunId },
    });

    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('Unknown runId');

    const retained = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: lastRunId, format: 'json' },
      })
    );
    expect(retained.runId).toBe(lastRunId);
    expect(retained.state).toBe('completed');
  });
});

describe('get_run_status — response detail', () => {
  beforeEach(() => {
    resetSpawnState();
    writeDefaultReport();
  });

  afterEach(() => {
    cleanupSpawnState();
    vi.restoreAllMocks();
  });

  async function startRun() {
    const run = mockNextSpawn(createSpawnControl(2468));
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', tag: '@smoke', format: 'json' },
      })
    );
    return { run, started };
  }

  it('returns only essential monitoring fields for a running run by default', async () => {
    const { run, started } = await startRun();
    markReportUpdatedBefore(started.startedAt);
    run.child.stderr.write(`${started.runId}[50/275]\n`);

    const result = await client.callTool({
      name: 'get_run_status',
      arguments: { runId: started.runId, format: 'json' },
    });
    const status = parseProgressRunStatusResult(result);

    expect(Object.keys(status)).toEqual(PROGRESS_FIELDS);
    expect(status).toEqual({
      runId: started.runId,
      state: 'running',
      elapsedMs: expect.any(Number),
      progress: { current: 50, total: 275 },
      exitCode: null,
      error: null,
      stats: null,
    });
    expect((result.content as TextContent[])[0].text).not.toContain('@smoke');
  });

  it('keeps unavailable progress null and distinguishes it from a zero count', async () => {
    const { run, started } = await startRun();

    expect((await poll({ runId: started.runId })).progress).toEqual({
      current: null,
      total: null,
    });

    run.child.stderr.write(`${started.runId}[0/3]\n`);
    expect((await poll({ runId: started.runId })).progress).toEqual({ current: 0, total: 3 });
  });

  it('reports completed and failed terminal state with exit code and final stats', async () => {
    for (const code of [0, 1]) {
      const { run, started } = await startRun();
      writeDefaultReport();
      markReportUpdatedAfter(started.startedAt);
      run.finish({ code });
      await waitForRunEvents();

      const status = parseProgressRunStatusResult(
        await client.callTool({
          name: 'get_run_status',
          arguments: { runId: started.runId, format: 'json' },
        })
      );

      expect(status).toEqual({
        runId: started.runId,
        state: code === 0 ? 'completed' : 'failed',
        elapsedMs: expect.any(Number),
        progress: { current: 2, total: 2 },
        exitCode: code,
        error: null,
        stats,
      });
    }
  });

  it('reports the terminating signal and error for a timed-out run', async () => {
    vi.useFakeTimers();
    mockProcessGroupSignalFailure();
    mockNextSpawn(createSpawnControl());
    const started = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'run_tests',
        arguments: { wait: false, detail: 'full', timeout: 1, format: 'json' },
      })
    );
    await vi.advanceTimersByTimeAsync(1);

    const status = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId: started.runId, format: 'json' },
      })
    );

    expect(status).toMatchObject({
      runId: started.runId,
      state: 'timedOut',
      signal: 'SIGTERM',
      error: expect.stringContaining('exceeded the 1ms timeout'),
    });
  });

  it('reports idle state with saved report stats and no process metadata by default', async () => {
    const status = parseProgressRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { workingDirectory: 'test/fixtures/pw-project', format: 'json' },
      })
    );

    expect(status).toEqual({
      runId: null,
      state: 'idle',
      elapsedMs: 0,
      progress: { current: null, total: null },
      exitCode: null,
      error: null,
      stats,
    });
  });

  it('returns every existing status field when detail is full', async () => {
    const { started } = await startRun();

    const status = await poll({ runId: started.runId, detail: 'full' });

    expect(Object.keys(status)).toEqual(Object.keys(started));
    expect(status).toMatchObject({ pid: 2468, tracking: true, signal: null });
  });

  it('keeps shared fields identical between progress and full detail', async () => {
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const { run, started } = await startRun();
    dateSpy.mockReturnValue(1_800_000_061_781);
    writeCustomReport({ suites, stats: { expected: 3, unexpected: 1, skipped: 0, duration: 9 } });
    markReportUpdatedAfter(started.startedAt);
    run.child.stderr.write(`${started.runId}[4/9]\n`);

    for (const args of [{ runId: started.runId }, {}]) {
      const reduced = await poll(args);
      const full = await poll({ ...args, detail: 'full' });
      expect(reduced.elapsedMs).toBe(61_781);
      for (const field of Object.keys(reduced)) expect(reduced[field]).toEqual(full[field]);
    }

    deleteReport();
    writeDefaultReport();
    const idleArgs = { workingDirectory: 'test/fixtures/pw-project' };
    const idleReduced = await poll(idleArgs);
    const idleFull = await poll({ ...idleArgs, detail: 'full' });
    for (const field of Object.keys(idleReduced)) {
      expect(idleReduced[field]).toEqual(idleFull[field]);
    }
  });

  it('rejects an unsupported detail value', async () => {
    const result = await client.callTool({
      name: 'get_run_status',
      arguments: { detail: 'verbose' },
    });

    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('detail');
    expect(text).not.toContain('run-');
  });

  it.each(['progress', 'full'] as const)(
    'keeps unknown runId and workingDirectory mismatch errors with detail %s',
    async (detail) => {
      const unknown = await client.callTool({
        name: 'get_run_status',
        arguments: { runId: 'run-does-not-exist', detail },
      });
      expect(unknown.isError).toBe(true);
      expect((unknown.content as TextContent[])[0].text).toBe(
        'ERROR: Unknown runId: run-does-not-exist'
      );

      const { started } = await startRun();
      const mismatch = await client.callTool({
        name: 'get_run_status',
        arguments: { runId: started.runId, workingDirectory: 'test/fixtures/pw-project', detail },
      });
      expect(mismatch.isError).toBe(true);
      const text = (mismatch.content as TextContent[])[0].text;
      expect(text).toContain('does not match');
      expect(text).not.toContain('@smoke');
    }
  );
});

describe('run_tests — background launch detail', () => {
  beforeEach(() => {
    resetSpawnState();
    deleteReport();
  });

  afterEach(() => {
    cleanupSpawnState();
    vi.restoreAllMocks();
  });

  async function launch(args: Record<string, unknown> = {}) {
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { wait: false, format: 'json', ...args },
    });
    expect(result.isError).toBeFalsy();
    return result;
  }

  it('returns only progress fields by default', async () => {
    mockNextSpawn(createSpawnControl(2468));

    const result = await launch({ tag: '@smoke', timeout: 123_456 });
    const data = parseProgressRunStatusResult(result);

    expect(Object.keys(data)).toEqual(PROGRESS_FIELDS);
    expect(data).toEqual({
      runId: expect.stringMatching(/^run-/),
      state: 'running',
      elapsedMs: expect.any(Number),
      progress: { current: null, total: null },
      exitCode: null,
      error: null,
      stats: null,
    });
    const text = (result.content as TextContent[])[0].text;
    for (const omitted of ['@smoke', 'results.json', 'startedAt']) {
      expect(text).not.toContain(omitted);
    }
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it.each(['progress', 'summary', 'failures'] as const)(
    'returns progress fields for detail "%s"',
    async (detail) => {
      mockNextSpawn(createSpawnControl());

      const data = parseProgressRunStatusResult(await launch({ detail }));

      expect(Object.keys(data)).toEqual(PROGRESS_FIELDS);
      expect(spawnMock.mock.calls[0][1]).toEqual([PLAYWRIGHT_CLI, 'test']);
    }
  );

  it('returns every tracking field when detail is full', async () => {
    mockNextSpawn(createSpawnControl(2468));

    const started = parseTrackedRunStatusResult(await launch({ detail: 'full', tag: '@smoke' }));
    const status = await poll({ runId: started.runId, detail: 'full' });

    expect(Object.keys(started)).toEqual(Object.keys(status));
    expect(started).toMatchObject({
      tracking: true,
      pid: 2468,
      completedAt: null,
      timeoutMs: 300_000,
      signal: null,
    });
    expect(started.command.args).toEqual([PLAYWRIGHT_CLI, 'test', '--grep', '@smoke']);
    expect(started.resultsFile.exists).toBe(false);
  });

  it('matches get_run_status for the same run state at both detail levels', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    mockNextSpawn(createSpawnControl());
    const progress = parseProgressRunStatusResult(await launch());
    expect(await poll({ runId: progress.runId })).toEqual(progress);

    mockNextSpawn(createSpawnControl());
    const full = parseTrackedRunStatusResult(
      await launch({ detail: 'full', workingDirectory: 'test/fixtures/pw-project' })
    );
    expect(await poll({ runId: full.runId, detail: 'full' })).toEqual(full);
  });

  it('tracks a default launch through completion with full metadata still available', async () => {
    const run = mockNextSpawn(createSpawnControl(1357));
    const { runId } = parseProgressRunStatusResult(await launch());

    run.child.stderr.write(`${runId}[1/2]\n`);
    expect((await poll({ runId })).progress).toEqual({ current: 1, total: 2 });

    const running = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId, detail: 'full', format: 'json' },
      })
    );
    expect(running).toMatchObject({ runId, state: 'running', pid: 1357, tracking: true });

    writeDefaultReport();
    markReportUpdatedAfter(running.startedAt);
    run.finish({ code: 0 });
    await waitForRunEvents();

    expect(await poll({ runId })).toEqual({
      runId,
      state: 'completed',
      elapsedMs: expect.any(Number),
      progress: { current: 2, total: 2 },
      exitCode: 0,
      error: null,
      stats,
    });
    const completed = parseTrackedRunStatusResult(
      await client.callTool({
        name: 'get_run_status',
        arguments: { runId, detail: 'full', format: 'json' },
      })
    );
    expect(completed).toMatchObject({ runId, state: 'completed', pid: 1357, stats });
    expect(completed.completedAt).toEqual(expect.any(String));
    expect(completed.resultsFile.updatedAfterStart).toBe(true);
  });

  it('omits signal from a progress launch that failed to spawn', async () => {
    spawnMock.mockImplementationOnce(() => {
      throw new Error('spawn threw');
    });

    const data = parseProgressRunStatusResult(await launch());

    expect(data).not.toHaveProperty('signal');
    expect(data).toMatchObject({ state: 'failed', exitCode: null });
    expect(data.error).toContain('spawn threw');
  });

  it('keeps launch errors identical for every detail value', async () => {
    const details = [undefined, 'progress', 'full', 'summary', 'failures'];
    const errorsFor = async (args: Record<string, unknown>) => {
      const texts = new Set<string>();
      for (const detail of details) {
        const result = await client.callTool({
          name: 'run_tests',
          arguments: { wait: false, ...args, detail },
        });
        expect(result.isError).toBe(true);
        texts.add((result.content as TextContent[])[0].text);
      }
      expect(texts.size).toBe(1);
      return [...texts][0];
    };

    expect(await errorsFor({ spec: '../../etc/passwd' })).toContain('within the project directory');
    expect(await errorsFor({ env: { ENV: 'staging' } })).toMatch(/^ERROR: /);
    expect(await errorsFor({ workingDirectory: '/' })).toMatch(/^ERROR: /);
    expect(spawnMock).not.toHaveBeenCalled();

    const workingDirectories = [
      '.',
      'test',
      'test/fixtures',
      'test/fixtures/test-results',
      'test/fixtures/pw-project',
    ];
    // Fill the active-run limit with launches at both background detail levels.
    const runIds: string[] = [];
    for (let i = 0; i < ACTIVE_RUN_LIMIT_UNDER_TEST; i++) {
      mockNextSpawn(createSpawnControl(6_000 + i));
      const args = { workingDirectory: workingDirectories[i] };
      runIds.push(
        i % 2 === 0
          ? (parseProgressRunStatusResult(await launch(args)).runId as string)
          : parseTrackedRunStatusResult(await launch({ ...args, detail: 'full' })).runId
      );
    }

    const active = await errorsFor({});
    expect(active).toContain('already running');
    expect(active).toContain(runIds[0]);
    expect(
      await errorsFor({ workingDirectory: workingDirectories[ACTIVE_RUN_LIMIT_UNDER_TEST] })
    ).toContain('Too many active Playwright runs');
    expect(spawnMock).toHaveBeenCalledTimes(ACTIVE_RUN_LIMIT_UNDER_TEST);
  });
});
