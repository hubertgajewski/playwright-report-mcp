import { afterAll, describe, expect, it, vi } from 'vitest';
import { setTimeout as delay } from 'timers/promises';
import { existsSync, mkdtempSync, readFileSync } from 'fs';
import { rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ForegroundQueue,
  runPlaywright,
  spawnPlaywright,
  startTimeout,
  stopPlaywright,
} from '../src/playwright-process.js';

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const directories: string[] = [];

afterAll(async () => {
  // Windows cannot remove the working directory of a process that is still exiting.
  const options = { recursive: true, force: true, maxRetries: 8, retryDelay: 200 };
  await Promise.all(directories.map((dir) => rm(dir, options)));
});

const NEVER = new AbortController().signal;

function run(script: string, timeoutMs = 30_000, signal = NEVER) {
  const cwd = mkdtempSync(join(tmpdir(), 'playwright-process-'));
  directories.push(cwd);
  const result = runPlaywright(
    [process.execPath, '-e', script],
    cwd,
    timeoutMs,
    process.env,
    signal
  );
  return { cwd, result };
}

describe('runPlaywright', () => {
  it('returns the exit code and the complete output', async () => {
    const { result } = run(
      `process.stdout.write('é'.repeat(200_000)); process.stderr.write('warning'); process.exitCode = 3;`
    );
    expect(await result).toEqual({
      status: 3,
      signal: null,
      stdout: 'é'.repeat(200_000),
      stderr: 'warning',
      timedOut: false,
      error: undefined,
    });
  });

  it('reports a command that cannot start', async () => {
    const result = await runPlaywright(['/does/not/exist'], tmpdir(), 30_000, process.env, NEVER);
    expect(result).toMatchObject({ status: null, timedOut: false });
    expect(result.error?.message).toContain('ENOENT');
  });

  it('reports arguments that cannot be passed to a process', async () => {
    const cmd = [process.execPath, 'null\0byte'];
    const result = await runPlaywright(cmd, tmpdir(), 30_000, process.env, NEVER);
    expect(result.error?.message).toContain('null bytes');
  });

  it('stops a command that writes too much output', async () => {
    const { result } = run(
      `const chunk = 'x'.repeat(1024 * 1024);
       const write = () => process.stdout.write(chunk, write);
       write();`
    );
    expect(await result).toMatchObject({
      timedOut: false,
      error: { message: 'the output is larger than 10 MB' },
    });
  });

  it.each([
    { name: 'bytes instead of characters', script: `process.stdout.write('é'.repeat(6e6));` },
    {
      name: 'both streams together',
      script: `process.stdout.write('x'.repeat(6e6)); process.stderr.write('x'.repeat(6e6));`,
    },
  ])('counts $name for the output limit', async ({ script }) => {
    const { result } = run(script);
    expect((await result).error?.message).toBe('the output is larger than 10 MB');
  });

  it('keeps the output error when the timeout passes while the command stops', async () => {
    const { result } = run(
      `process.on('SIGINT', () => {});
       process.stdout.write('x'.repeat(11 * 1024 * 1024));
       setInterval(() => {}, 1000);`,
      2_000
    );
    expect(await result).toMatchObject({
      timedOut: false,
      error: { message: 'the output is larger than 10 MB' },
    });
  }, 15_000);

  const waitForFile = (file: string) =>
    vi.waitFor(() => expect(existsSync(file)).toBe(true), { timeout: 10_000, interval: 20 });
  // Never ends by itself, and ignores the request to shut down.
  const stubborn = `process.on('SIGINT', () => {});
    require('fs').writeFileSync('started', '');
    setInterval(() => {}, 1000);`;

  it('stops a command when its call is cancelled', async () => {
    const call = new AbortController();
    // The timeout passes while the command is being stopped.
    const { cwd, result } = run(stubborn, 3_000, call.signal);
    await waitForFile(join(cwd, 'started'));
    call.abort();
    expect(await result).toMatchObject({
      timedOut: false,
      error: { message: 'the call was cancelled' },
    });
  }, 15_000);

  it('keeps the timeout when the call is cancelled while the command stops', async () => {
    const call = new AbortController();
    setTimeout(() => call.abort(), 2_500);
    const { result } = run(
      `process.on('SIGINT', () => setTimeout(() => process.exit(), 1_500));
       setInterval(() => {}, 1000);`,
      2_000,
      call.signal
    );
    expect(await result).toMatchObject({ timedOut: true, error: undefined });
  }, 15_000);

  it('does not start a command for a call that is already cancelled', async () => {
    const { cwd, result } = run(
      `require('fs').writeFileSync('started', '');`,
      30_000,
      AbortSignal.abort()
    );
    expect((await result).error?.message).toBe('the call was cancelled');
    await delay(500);
    expect(existsSync(join(cwd, 'started'))).toBe(false);
  });

  // The child leads a process group of its own, like a browser or the web server, and
  // its own child shares that group. None of them stops by itself.
  const spawnBusyTree = `
    const { spawn } = require('child_process');
    const busy = "require('fs').writeFileSync('grandchild', String(process.pid)); for (;;);";
    const middle = "require('child_process').spawn(process.execPath, ['-e', " +
      JSON.stringify(busy) + "], { stdio: 'ignore' });" +
      "require('fs').writeFileSync('child', String(process.pid)); setInterval(() => {}, 1000);";
    spawn(process.execPath, ['-e', middle], {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
    });
    setInterval(() => {}, 1000);`;

  it.concurrent.each([
    { name: 'ignores SIGINT', onSigint: '() => {}' },
    { name: 'exits on SIGINT without its children', onSigint: '() => process.exit(130)' },
  ])(
    'stops every descendant of a command that $name',
    async ({ onSigint }) => {
      const { cwd, result } = run(`process.on('SIGINT', ${onSigint}); ${spawnBusyTree}`, 5_000);
      const outcome = await result;
      expect(outcome.timedOut).toBe(true);

      const files = ['child', 'grandchild'].map((name) => join(cwd, name));
      expect(files.map((file) => existsSync(file))).toEqual([true, true]);
      const pids = files.map((file) => Number(readFileSync(file, 'utf8')));
      const deadline = Date.now() + 5_000;
      while (pids.some(isAlive) && Date.now() < deadline) await delay(50);
      const alive = pids.filter(isAlive);
      for (const pid of alive) process.kill(pid, 'SIGKILL');
      expect(alive).toEqual([]);
    },
    30_000
  );

  // The command exits at once, but its child keeps the inherited output open.
  const leaveChild = (detached: boolean) => `
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12_000)'], {
      detached: ${detached},
      stdio: 'inherit',
    });
    child.unref();
    require('fs').writeFileSync('child', String(child.pid));`;

  it('times out when the command has exited but its output stays open', async () => {
    const startedAt = Date.now();
    const { cwd, result } = run(leaveChild(true), 2_000);
    const { timedOut } = await result;
    const elapsedMs = Date.now() - startedAt;
    const pid = Number(readFileSync(join(cwd, 'child'), 'utf8'));
    // Otherwise the output was not open until the timeout.
    expect(isAlive(pid)).toBe(true);
    process.kill(pid, 'SIGKILL');
    expect(timedOut).toBe(true);
    expect(elapsedMs).toBeLessThan(8_000);
  }, 20_000);

  it.skipIf(process.platform === 'win32')(
    'stops the process group of a background command that has exited',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'playwright-process-'));
      directories.push(cwd);
      const cmd = [process.execPath, '-e', leaveChild(false)];
      const child = spawnPlaywright(cmd, cwd, process.env, true);
      const closed = new Promise((done) => child.once('close', done));
      await new Promise((done) => child.once('exit', done));
      const pid = Number(readFileSync(join(cwd, 'child'), 'utf8'));
      expect(isAlive(pid)).toBe(true);

      stopPlaywright(child);
      expect(await Promise.race([closed.then(() => 'closed'), delay(5_000)])).toBe('closed');
      await delay(200);
      expect(isAlive(pid)).toBe(false);
    },
    20_000
  );

  it.skipIf(process.platform === 'win32')(
    'interrupts a command once when it is stopped again with a shorter grace period',
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), 'playwright-process-'));
      directories.push(cwd);
      const script = `process.on('SIGINT', () => require('fs').appendFileSync('signals', 'x'));
        require('fs').writeFileSync('started', '');
        setInterval(() => {}, 1000);`;
      const child = spawnPlaywright([process.execPath, '-e', script], cwd, process.env);
      const closed = new Promise((done) => child.once('close', done));
      await waitForFile(join(cwd, 'started'));

      stopPlaywright(child, 20_000);
      await waitForFile(join(cwd, 'signals'));
      stopPlaywright(child, 500);
      expect(await Promise.race([closed.then(() => 'closed'), delay(5_000)])).toBe('closed');
      expect(readFileSync(join(cwd, 'signals'), 'utf8')).toBe('x');
    },
    20_000
  );

  it.skipIf(process.platform === 'win32')('lets the command shut down by itself', async () => {
    const { result } = run(
      `process.on('SIGINT', () => { console.log('cleaned up'); process.exit(130); });
       setInterval(() => {}, 1000);`,
      1_000
    );
    expect(await result).toMatchObject({ status: 130, timedOut: true });
  });
});

describe('startTimeout', () => {
  it('does not fire at once for a delay that is too long for Node.js', async () => {
    let fired = false;
    const timeout = startTimeout(() => (fired = true), 2 ** 31);
    await delay(50);
    clearTimeout(timeout);
    expect(fired).toBe(false);
  });
});

describe('ForegroundQueue', () => {
  it('runs tasks in order, one at a time, and continues after a failure', async () => {
    const queue = new ForegroundQueue();
    const events: string[] = [];
    const task =
      (name: string, fails = false) =>
      async () => {
        events.push(`${name} starts`);
        await delay(10);
        events.push(`${name} ends`);
        if (fails) throw new Error(name);
        return name;
      };

    const results = await Promise.allSettled([
      queue.enqueue(task('first', true)),
      queue.enqueue(task('second')),
      queue.enqueue(task('third')),
    ]);

    expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect(events).toEqual(
      ['first', 'second', 'third'].flatMap((name) => [`${name} starts`, `${name} ends`])
    );
  });
});
