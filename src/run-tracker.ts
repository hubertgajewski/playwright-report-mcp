import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { errorMessage } from './errors.js';
import {
  readLastReport,
  resultsFileStatus,
  type PwReport,
  type ResultsPathConfig,
  type ResultsFileStatus,
} from './results.js';

export const RUN_STATUS_DETAIL_LEVELS = ['progress', 'full'] as const;
export type RunStatusDetail = (typeof RUN_STATUS_DETAIL_LEVELS)[number];

const MAX_ACTIVE_RUNS = 4;
const MAX_TRACKED_RUNS = 50;
const KILL_ESCALATION_MS = 5_000;
const PROGRESS_REPORTER = fileURLToPath(new URL('./progress-reporter.js', import.meta.url));
const LINE_PROGRESS =
  /(?:^|\n|\x1b\[2K)\[(\d{1,10})\/(\d{1,10})\] (?=[^\r\n]{1,1024}:\d{1,10}:\d{1,10} ›)/g;

type TrackedRunState = 'running' | 'completed' | 'failed' | 'timedOut';

interface RunProgress {
  current: number | null;
  total: number | null;
}

interface TrackedRun {
  id: string;
  cwd: string;
  cmd: string[];
  envKeys: string[];
  pid: number | null;
  state: TrackedRunState;
  startedAt: string;
  startedAtMs: number;
  completedAt: string | null;
  timeoutMs: number;
  progress: RunProgress;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error: string | null;
  resultsFile: ResultsFileStatus | null;
  reportStats: PwReport['stats'] | null;
  liveStatsMtimeMs: number | null;
  liveStats: PwReport['stats'] | null;
}

function nextStableRunId(): string {
  return `run-${randomUUID()}`;
}

function emptyProgress(): RunProgress {
  return { current: null, total: null };
}

function progressReader(pattern: RegExp, update: (current: number, total: number) => void) {
  let carry = '';
  return (chunk: Buffer | string) => {
    const text = carry + chunk.toString();
    for (const match of text.matchAll(pattern)) {
      const current = Number(match[1]);
      const total = Number(match[2]);
      if (current <= total) update(current, total);
    }
    // Keep enough for a split line marker including the project, path and location.
    carry = text.slice(-1100);
  };
}

function terminalProgressFromStats(stats: PwReport['stats'] | null): RunProgress | null {
  if (!stats) return null;
  const total = stats.expected + stats.unexpected + (stats.flaky ?? 0) + stats.skipped;
  return { current: total, total };
}

interface FullRunStatus {
  runId: string | null;
  state: TrackedRunState | 'idle';
  elapsedMs: number;
  progress: RunProgress;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error: string | null;
  stats: PwReport['stats'] | null;
}

// Project the essential monitoring fields from the full status so shared fields
// always carry identical values. A terminating signal is only present when set.
function statusForDetail<T extends FullRunStatus>(status: T, detail: RunStatusDetail) {
  if (detail === 'full') return status;
  const { runId, state, elapsedMs, progress, exitCode, signal, error, stats } = status;
  return {
    runId,
    state,
    elapsedMs,
    progress,
    exitCode,
    ...(signal !== null ? { signal } : {}),
    error,
    stats,
  };
}

function signalProcessTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals) {
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to signaling the direct child when process-group signaling is unavailable.
    }
  }
  child.kill(signal);
}

export class RunTracker {
  private readonly runs = new Map<string, TrackedRun>();

  constructor(private readonly config: ResultsPathConfig) {}

  private startRunError(cwd: string): string | null {
    const active = this.activeRuns();
    const activeForDir = active.find((run) => run.cwd === cwd);
    if (activeForDir) {
      return (
        `A Playwright run is already running for workingDirectory "${cwd}" ` +
        `(runId: ${activeForDir.id}). Poll get_run_status before starting another run there.`
      );
    }

    const activeCount = active.length;
    if (activeCount >= MAX_ACTIVE_RUNS) {
      return (
        `Too many active Playwright runs (${activeCount}). ` +
        `Wait for one to finish before starting another tracked run.`
      );
    }

    return null;
  }

  startTrackedRun(
    cmd: string[],
    cwd: string,
    timeoutMs: number,
    env: NodeJS.ProcessEnv = process.env,
    envKeys: string[] = []
  ): { run: TrackedRun } | { error: string } {
    const startError = this.startRunError(cwd);
    if (startError) return { error: startError };

    const now = Date.now();
    const run: TrackedRun = {
      id: nextStableRunId(),
      cwd,
      cmd,
      envKeys,
      pid: null,
      state: 'running',
      startedAt: new Date(now).toISOString(),
      startedAtMs: now,
      completedAt: null,
      timeoutMs,
      progress: emptyProgress(),
      exitCode: null,
      signal: null,
      error: null,
      resultsFile: null,
      reportStats: null,
      liveStatsMtimeMs: null,
      liveStats: null,
    };
    this.runs.set(run.id, run);
    this.evictOldTrackedRuns();

    let settled = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn>;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let killEscalationHandle: ReturnType<typeof setTimeout> | null = null;

    const complete = () => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (killEscalationHandle && (!timedOut || process.platform === 'win32'))
        clearTimeout(killEscalationHandle);
      run.completedAt = new Date().toISOString();
      this.evictOldTrackedRuns();
    };

    try {
      child = spawn(cmd[0], cmd.slice(1), {
        cwd,
        // PW_TEST_REPORTER appends to the configured reporters. Never replace
        // a reporter the project already supplies through the same hook.
        env: env.PW_TEST_REPORTER
          ? env
          : { ...env, PW_TEST_REPORTER: PROGRESS_REPORTER, PW_MCP_RUN_ID: run.id },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      run.state = 'failed';
      run.error = `Failed to spawn Playwright: ${errorMessage(e)}`;
      this.captureRunReport(run);
      complete();
      return { run };
    }

    run.pid = child.pid ?? null;
    // The two pipes can deliver the reporter's initial zero after a line marker.
    const updateProgress = (current: number, total: number) => {
      if (run.progress.total !== null && total !== run.progress.total) return;
      if (run.progress.current !== null && current <= run.progress.current) return;
      run.progress = { current, total };
    };

    // Older Playwright versions may only provide line output. Stop parsing it
    // once the reporter starts, since line counts include retry attempts.
    let hasReporter = false;
    const readLine = progressReader(LINE_PROGRESS, updateProgress);
    child.stdout?.setEncoding('utf8').on('data', (chunk) => {
      if (!hasReporter) readLine(chunk);
    });
    const marker = new RegExp(`${run.id}\\[(\\d{1,10})/(\\d{1,10})\\]`, 'g');
    child.stderr?.on(
      'data',
      progressReader(marker, (current, total) => {
        // Only the first reporter marker can correct an unrelated stdout total.
        if (!hasReporter && run.progress.total !== total) run.progress = emptyProgress();
        hasReporter = true;
        updateProgress(current, total);
      })
    );
    child.once('error', (e) => {
      if (timedOut) {
        run.state = 'timedOut';
      } else {
        run.state = 'failed';
        run.error = `Failed to spawn Playwright: ${errorMessage(e)}`;
      }
      this.captureRunReport(run);
      complete();
    });
    child.once('close', (code, signal) => {
      if (!settled) {
        run.exitCode = code;
        if (signal !== null) run.signal = signal;
      }
      if (!settled) {
        run.state = timedOut ? 'timedOut' : code === 0 ? 'completed' : 'failed';
      }
      if (!settled) this.captureRunReport(run);
      complete();
    });

    timeoutHandle = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      run.error = `Playwright test run exceeded the ${timeoutMs}ms timeout and was killed.`;
      signalProcessTree(child, 'SIGTERM');
      if (settled) return;
      killEscalationHandle = setTimeout(() => {
        if (!timedOut) return;
        if (!settled) run.signal = 'SIGKILL';
        signalProcessTree(child, 'SIGKILL');
      }, KILL_ESCALATION_MS);
      killEscalationHandle.unref?.();
    }, timeoutMs);

    return { run };
  }

  runStatus(run: TrackedRun, detail: RunStatusDetail = 'full') {
    return statusForDetail(this.fullRunStatus(run), detail);
  }

  private fullRunStatus(run: TrackedRun) {
    const resultsFile = run.resultsFile ?? resultsFileStatus(this.config, run.cwd, run.startedAtMs);
    const endedAtMs = run.completedAt ? Date.parse(run.completedAt) : Date.now();
    const stats =
      run.reportStats ?? (run.state === 'running' ? this.liveStatsForRun(run, resultsFile) : null);

    return {
      runId: run.id,
      state: run.state,
      tracking: true,
      pid: run.pid,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      elapsedMs: Math.max(0, endedAtMs - run.startedAtMs),
      timeoutMs: run.timeoutMs,
      command: {
        executable: run.cmd[0],
        args: run.cmd.slice(1),
        cwd: run.cwd,
      },
      ...(run.envKeys.length > 0 ? { envKeys: run.envKeys } : {}),
      progress:
        run.completedAt === null
          ? run.progress
          : (terminalProgressFromStats(stats) ?? run.progress),
      exitCode: run.exitCode,
      signal: run.signal,
      error: run.error,
      resultsFile,
      stats,
    };
  }

  private liveStatsForRun(
    run: TrackedRun,
    resultsFile: ResultsFileStatus
  ): PwReport['stats'] | null {
    if (!resultsFile.updatedAfterStart || resultsFile.mtimeMs === null) return null;

    if (run.liveStatsMtimeMs === resultsFile.mtimeMs) return run.liveStats;

    run.liveStatsMtimeMs = resultsFile.mtimeMs;
    run.liveStats = readLastReport(this.config, run.cwd)?.stats ?? null;
    return run.liveStats;
  }

  idleStatus(cwd: string, detail: RunStatusDetail = 'full') {
    return statusForDetail(this.fullIdleStatus(cwd), detail);
  }

  private fullIdleStatus(cwd: string) {
    return {
      runId: null,
      state: 'idle' as const,
      tracking: false,
      pid: null,
      startedAt: null,
      completedAt: null,
      elapsedMs: 0,
      timeoutMs: null,
      command: null,
      progress: emptyProgress(),
      exitCode: null,
      signal: null,
      error: null,
      resultsFile: resultsFileStatus(this.config, cwd),
      stats: readLastReport(this.config, cwd)?.stats ?? null,
    };
  }

  latestRunForDir(cwd: string): TrackedRun | null {
    let latest: TrackedRun | null = null;
    for (const run of this.runs.values()) {
      if (run.cwd !== cwd) continue;
      latest = run;
    }
    return latest;
  }

  getRun(runId: string): TrackedRun | null {
    return this.runs.get(runId) ?? null;
  }

  private activeRuns(): TrackedRun[] {
    return Array.from(this.runs.values()).filter((run) => run.completedAt === null);
  }

  private evictOldTrackedRuns() {
    for (const run of this.runs.values()) {
      if (this.runs.size <= MAX_TRACKED_RUNS) return;
      if (run.completedAt !== null) this.runs.delete(run.id);
    }
  }

  private captureRunReport(run: TrackedRun) {
    run.resultsFile = resultsFileStatus(this.config, run.cwd, run.startedAtMs);
    run.reportStats = run.resultsFile.updatedAfterStart
      ? (readLastReport(this.config, run.cwd)?.stats ?? null)
      : null;
  }
}
