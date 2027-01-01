import { execFile, spawn, spawnSync, type ChildProcess } from 'child_process';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const STOP_GRACE_MS = 3_000;
// Clients kill a server that does not exit soon, often about 2 seconds later.
const SHUTDOWN_GRACE_MS = 1_000;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
// Node.js runs a timer with a longer delay immediately.
const MAX_TIMER_MS = 2 ** 31 - 1;

const running = new Set<ChildProcess>();
const stopping = new WeakSet<ChildProcess>();
let shuttingDown = false;

export interface PlaywrightResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  error?: Error;
}

export function spawnPlaywright(
  cmd: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  detached = false
) {
  if (shuttingDown) throw new Error('the server is shutting down');
  const child = spawn(cmd[0], cmd.slice(1), {
    cwd,
    env,
    detached,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  running.add(child);
  const remove = () => running.delete(child);
  child.once('close', remove);
  child.once('error', remove);
  return child;
}

export function startTimeout(callback: () => void, timeoutMs: number) {
  return setTimeout(callback, Math.min(timeoutMs, MAX_TIMER_MS));
}

/** Run Playwright until it ends or `signal` aborts, without blocking the server. */
export function runPlaywright(
  cmd: string[],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal
): Promise<PlaywrightResult> {
  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let outputBytes = 0;
    let timedOut = false;
    let error: Error | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finish = (status: number | null, exitSignal: NodeJS.Signals | null) => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      resolve({
        status,
        signal: exitSignal,
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
        timedOut,
        error,
      });
    };

    const stop = (reason: string) => {
      if (timedOut || error) return;
      error = new Error(reason);
      clearTimeout(timeout);
      stopPlaywright(child);
    };
    const cancel = () => stop('the call was cancelled');

    let child: ReturnType<typeof spawnPlaywright>;
    try {
      // A call can be cancelled while it waits for its turn.
      if (signal.aborted) throw new Error('the call was cancelled');
      child = spawnPlaywright(cmd, cwd, env);
    } catch (e) {
      error = e as Error;
      finish(null, null);
      return;
    }

    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      if (timedOut || error) return;
      chunks.push(chunk);
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) stop('the output is larger than 10 MB');
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.once('error', (e) => {
      error ??= e;
      finish(null, null);
    });
    child.once('close', finish);
    signal.addEventListener('abort', cancel);
    timeout = startTimeout(() => {
      timedOut = true;
      stopPlaywright(child);
    }, timeoutMs);
  });
}

/**
 * Stop Playwright and everything it started: test workers, browsers, and the
 * `webServer` of the project. Another call for the same child can only shorten the grace
 * period, because a second SIGINT would interrupt the cleanup of Playwright.
 */
export function stopPlaywright(child: ChildProcess, graceMs = STOP_GRACE_MS) {
  const isFirstStop = !stopping.has(child);
  stopping.add(child);
  const hasExited = () => child.exitCode !== null || child.signalCode !== null;
  // A process that outlives Playwright can keep the inherited output open, which would
  // delay the `close` event of the child.
  const closeOutput = () => {
    child.stdout?.destroy();
    child.stderr?.destroy();
  };
  if (hasExited()) closeOutput();
  else child.once('exit', closeOutput);

  if (process.platform === 'win32') {
    // Windows has no signal that lets Playwright shut down by itself. The process
    // tree can be found only while Playwright is running.
    const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    const args = ['/pid', String(child.pid), '/T', '/F'];
    if (isFirstStop && !hasExited()) {
      execFile(taskkill, args, { timeout: STOP_GRACE_MS }, () => child.kill('SIGKILL'));
    }
    return;
  }

  // Processes that outlive Playwright can no longer be found through their parent.
  const known = hasExited() ? [] : processTree(listProcesses(), child.pid);
  const killRemaining = () => {
    clearTimeout(grace);
    child.off('exit', killRemaining);
    const current = listProcesses();
    const tree = hasExited() ? [] : processTree(current, child.pid);
    for (const [pid, group] of new Map([...known, ...tree])) {
      if (pid === group) {
        // Browsers and the `webServer` lead process groups of their own.
        forceKill(-pid);
      } else if (current.get(pid)?.group === group) {
        forceKill(pid);
      }
    }
    // The group of a background run can outlive Playwright, which led it. A process that
    // then has the ID of Playwright is unrelated.
    if (child.pid && !(hasExited() && current.has(child.pid))) forceKill(-child.pid);
    child.kill('SIGKILL');
  };
  // As with Ctrl+C, Playwright closes browsers, stops the `webServer`, and writes its
  // reports. It cannot do so while a test blocks its worker.
  const grace = setTimeout(killRemaining, graceMs);
  if (hasExited()) {
    killRemaining();
    return;
  }
  child.once('exit', killRemaining);
  if (isFirstStop) child.kill('SIGINT');
}

/** Stop all active runs and start no others. Resolves when they have ended. */
export async function shutDownPlaywright(): Promise<void> {
  shuttingDown = true;
  await Promise.all(
    [...running].map((child) => {
      const closed = new Promise((resolve) => child.once('close', resolve));
      stopPlaywright(child, SHUTDOWN_GRACE_MS);
      return closed;
    })
  );
}

function forceKill(pid: number) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // The process has already exited.
  }
}

type ProcessTable = Map<number, { parent: number; group: number }>;

function listProcesses(): ProcessTable {
  const processes: ProcessTable = new Map();
  const add = (pid: string, parent: string, group: string) =>
    processes.set(Number(pid), { parent: Number(parent), group: Number(group) });

  if (process.platform === 'linux') {
    // Slim container images have no `ps`.
    for (const pid of readProcessIds()) {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        // "pid (name) state parent group …", where the name can contain anything.
        const [, parent, group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        add(pid, parent, group);
      } catch {
        // The process has already exited.
      }
    }
    return processes;
  }
  const { stdout } = spawnSync('ps', ['-Ao', 'pid=,ppid=,pgid='], {
    encoding: 'utf8',
    timeout: 1_000,
  });
  for (const line of (stdout ?? '').split('\n')) {
    const [pid, parent, group] = line.trim().split(/\s+/);
    if (group) add(pid, parent, group);
  }
  return processes;
}

function readProcessIds(): string[] {
  try {
    return readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return [];
  }
}

/** The process `root` and its descendants, as pairs of process ID and group ID. */
function processTree(processes: ProcessTable, root: number | undefined): [number, number][] {
  const info = root === undefined ? undefined : processes.get(root);
  if (root === undefined || !info) return [];
  const children = [...processes].filter(([, { parent }]) => parent === root);
  return [[root, info.group], ...children.flatMap(([pid]) => processTree(processes, pid))];
}

/**
 * Runs foreground commands one at a time, in the order they arrive, so that they
 * neither overload the machine nor overwrite each other's results.
 */
export class ForegroundQueue {
  private last: Promise<unknown> = Promise.resolve();

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.last.then(task);
    this.last = result.catch(() => {});
    return result;
  }
}
