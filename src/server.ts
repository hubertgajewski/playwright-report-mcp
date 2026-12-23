import { McpServer } from '@modelcontextprotocol/server';
import { spawnSync } from 'child_process';
import { closeSync, constants, fstatSync, openSync } from 'fs';
import { readUpTo } from './bounded-read.js';
import { stripVTControlCharacters } from 'node:util';
import { z } from 'zod';
import { loadConfig, type ServerConfig } from './config.js';
import { validateEnvOverrides } from './env-policy.js';
import { errorMessage } from './errors.js';
import { loadPackageMeta, type PackageMeta } from './package-meta.js';
import { resolveContainedRealPath, resolveWorkingDir } from './path-policy.js';
import {
  buildListTestsCmd,
  collectSpecs,
  listErrorTexts,
  parseFullListJson,
  parseListJson,
  readLastReportResult,
  resultErrorText,
  resultErrorTexts,
  RUN_TESTS_DETAIL_LEVELS,
  summarizeRunReport,
  type PwReport,
} from './results.js';
import { RUN_STATUS_DETAIL_LEVELS, RunTracker } from './run-tracker.js';

function runPlaywright(cmd: string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv) {
  return spawnSync(cmd[0], cmd.slice(1), {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
}

function ok(data: unknown, pretty: boolean) {
  const text = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
  return { content: [{ type: 'text' as const, text }] };
}

function err(message: string) {
  return { content: [{ type: 'text' as const, text: `ERROR: ${message}` }], isError: true };
}

// Foreground runs accept RUN_TESTS_DETAIL_LEVELS; background runs accept "progress" and "full".
const RUN_TESTS_INPUT_DETAIL_LEVELS = [...RUN_TESTS_DETAIL_LEVELS, 'progress'] as const;

const MAX_ATTACHMENT_BYTES = 1_000_000;
// Bounds the get_test_attachment ambiguity error; the total count is always reported.
const MAX_LISTED_MATCHES = 10;

function assertNever(value: never): never {
  throw new Error(`Unhandled case: ${String(value)}`);
}

// O_NOFOLLOW refuses a final path component that became a symlink after the
// containment check; O_NONBLOCK keeps a FIFO from hanging the open. Neither
// flag exists on Windows.
const ATTACHMENT_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Decide whether get_test_attachment could return one attachment. Returns
 * null when the file is missing, an open descriptor when it is readable text,
 * or the error the caller would see when it is refused. The caller reads
 * the descriptor without reopening the path, so the file that passed the
 * checks is the file that is read, and must close it.
 */
function checkAttachment(
  dir: string,
  name: string,
  contentType: string,
  path: string
): { ok: true; fd: number } | { ok: false; error: string } | null {
  const refuse = (error: string) => ({ ok: false as const, error });
  // A binary attachment is reported as binary even when its path is also refused.
  const binary = contentType.startsWith('text/')
    ? null
    : `Attachment "${name}" is binary (${contentType}) and cannot be returned as text.`;

  const resolved = resolveContainedRealPath(dir, path);
  if (resolved.ok === false) {
    switch (resolved.reason) {
      case 'missing':
        return null;
      case 'escaped':
        return refuse(
          binary ?? `Attachment "${name}" path "${path}" escapes workingDirectory "${dir}".`
        );
      case 'symlink':
        return refuse(
          binary ??
            `Attachment "${name}" path "${path}" resolves via symlink to "${resolved.realPath}", which escapes workingDirectory "${dir}".`
        );
      case 'unreadable':
        return refuse(
          binary ?? `Attachment "${name}" path "${path}" cannot be opened (${resolved.code}).`
        );
      default:
        return assertNever(resolved);
    }
  }
  if (binary) return refuse(binary);

  let fd: number;
  try {
    fd = openSync(resolved.path, ATTACHMENT_OPEN_FLAGS);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    return refuse(`Attachment "${name}" path "${path}" cannot be opened (${code ?? 'unknown'}).`);
  }
  let error: string | null;
  try {
    const stat = fstatSync(fd);
    error = !stat.isFile()
      ? `Attachment "${name}" path "${path}" is not a regular file.`
      : stat.size > MAX_ATTACHMENT_BYTES
        ? `Attachment "${name}" is too large to return inline (${stat.size} bytes).`
        : null;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    error = `Attachment "${name}" path "${path}" cannot be opened (${code ?? 'unknown'}).`;
  }
  if (error === null) return { ok: true, fd };
  closeSync(fd);
  return refuse(error);
}

type ToolResult = ReturnType<typeof ok> | ReturnType<typeof err>;

type ReportOrError = { ok: true; report: PwReport } | { ok: false; response: ToolResult };

type ResolvedSpecArgument = { ok: true; arg: string } | { ok: false; response: ToolResult };

type SpecCandidateResult =
  { ok: true; path: string } | { ok: false; response: ToolResult; missing: boolean };

const LAST_REPORT_MESSAGES = {
  missing: 'No results.json found — run tests first.',
  invalid: (error: string, path: string) => `Invalid results.json at "${path}": ${error}`,
};

function withWorkingDir(
  config: ServerConfig,
  workingDirectory: string | undefined,
  handler: (wd: { dir: string }) => ToolResult | Promise<ToolResult>
) {
  const wd = resolveWorkingDir(config, workingDirectory);
  if ('error' in wd) return err(wd.error);
  return handler(wd);
}

const prettyField = z
  .boolean()
  .default(false)
  .describe('Pretty-print the JSON response with two-space indentation. Defaults to compact JSON.');

const envField = z
  .record(z.string(), z.string())
  .optional()
  .describe(
    'Environment variable overrides for the Playwright child process. Each key must be listed in PW_ALLOWED_ENV. Dangerous names (NODE_*, NPM_CONFIG_*, PATH, proxies, secrets) are always rejected. Values are never echoed in get_run_status.'
  );

function spawnFailure(result: ReturnType<typeof runPlaywright>, timeoutMessage: string) {
  if (result.error) {
    // Node's spawnSync({ timeout }) populates BOTH error.code='ETIMEDOUT' and signal='SIGTERM'
    // when the timer fires, so this check must precede the generic spawn-failure branch.
    if ('code' in result.error && result.error.code === 'ETIMEDOUT') return err(timeoutMessage);
    return err(`Failed to spawn Playwright: ${result.error.message}`);
  }
  if (result.status === null && result.signal) {
    return err(`Playwright terminated by signal: ${result.signal}`);
  }
  return null;
}

function parseLocationSuffix(spec: string): { path: string; suffix: string } | null {
  const match = spec.match(/^(.+?)(:\d+(?::\d+)?)$/);
  return match ? { path: match[1], suffix: match[2] } : null;
}

function specPathError(
  wdDir: string,
  spec: string,
  specPath: ReturnType<typeof resolveContainedRealPath>
) {
  if (specPath.ok === true) {
    if (!specPath.stat.isFile()) return err(`spec path must point to a file: "${spec}"`);
    return null;
  }

  switch (specPath.reason) {
    case 'escaped':
      return err('spec path must be within the project directory');
    case 'missing':
      return err(`spec path was not found: "${spec}"`);
    case 'unreadable':
      return err(`spec path cannot be accessed (${specPath.code}): "${spec}"`);
    case 'symlink':
      return err(
        `spec path "${spec}" resolves via symlink to "${specPath.realPath}", which escapes workingDirectory "${wdDir}".`
      );
    default:
      return assertNever(specPath);
  }
}

function validateSpecCandidate(
  wdDir: string,
  spec: string,
  candidate: string
): SpecCandidateResult {
  const specPath = resolveContainedRealPath(wdDir, candidate);
  const response = specPathError(wdDir, spec, specPath);
  if (!response && specPath.ok === true) return { ok: true, path: specPath.path };

  return {
    ok: false,
    missing: specPath.ok === false && specPath.reason === 'missing',
    response: response ?? err(`Unable to validate spec path: "${spec}"`),
  };
}

function resolveSpecArgument(wdDir: string, spec: string): ResolvedSpecArgument {
  const direct = validateSpecCandidate(wdDir, spec, spec);
  if (direct.ok) return { ok: true, arg: direct.path };
  if (!direct.missing) return { ok: false, response: direct.response };

  const location = parseLocationSuffix(spec);
  if (!location) return { ok: false, response: direct.response };

  const filtered = validateSpecCandidate(wdDir, spec, location.path);
  if (filtered.ok) return { ok: true, arg: `${filtered.path}${location.suffix}` };

  return { ok: false, response: filtered.response };
}

function readReportOrError(
  config: ServerConfig,
  dir: string,
  messages: { missing: string; invalid: (error: string, path: string) => string }
): ReportOrError {
  const report = readLastReportResult(config, dir);
  if (report.ok) return { ok: true, report: report.report };

  switch (report.reason) {
    case 'missing':
      return { ok: false, response: err(messages.missing) };
    case 'invalid':
      return { ok: false, response: err(messages.invalid(report.error, report.path)) };
    default:
      return assertNever(report);
  }
}

export interface CreateServerOptions {
  config?: ServerConfig;
  packageMeta?: PackageMeta;
}

export function createServer(options: CreateServerOptions = {}) {
  const config = options.config ?? loadConfig();
  const pkg = options.packageMeta ?? loadPackageMeta();
  const server = new McpServer({ name: pkg.name, version: pkg.version });
  const runTracker = new RunTracker(config);

  const workingDirectoryField = z
    .string()
    .optional()
    .describe(
      'Playwright project directory. Absolute or relative to the MCP server launch directory. Defaults to ".". Must be under PW_ALLOWED_DIRS.'
    );

  const runStatusWorkingDirectoryField = z
    .string()
    .optional()
    .describe(
      'Playwright project directory. Absolute or relative to the MCP server launch directory. Defaults to ".". Must be under PW_ALLOWED_DIRS. Used to find the latest tracked run when runId is omitted; when supplied with runId, it must resolve to that run working directory.'
    );

  server.registerTool(
    'run_tests',
    {
      description:
        'Run Playwright tests and return structured results. Foreground runs return exitCode, stats, unexpected failures, and flaky tests by default; set detail to "full" for every test result. Background runs (wait false) return the same progress fields as get_run_status by default; set detail to "full" for process and results.json metadata.',
      inputSchema: z.object({
        workingDirectory: workingDirectoryField,
        spec: z.string().optional().describe('Spec file path, e.g. tests/navigation.spec.ts'),
        browser: z
          .enum(['Chromium', 'Firefox', 'Webkit', 'Mobile Chrome', 'Mobile Safari'])
          .optional(),
        tag: z.string().optional().describe('Tag filter, e.g. @smoke or @regression'),
        timeout: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Timeout in milliseconds for the whole test run. Defaults to 300000.'),
        wait: z
          .boolean()
          .optional()
          .describe(
            'Wait for completion before returning. Defaults to true. Set false to start a background run and poll it with get_run_status.'
          ),
        updateSnapshots: z
          .enum(['all', 'changed', 'missing', 'none'])
          .optional()
          .describe(
            'Update snapshot baselines. Playwright default is "missing"; "changed" updates differing + missing.'
          ),
        headed: z
          .boolean()
          .optional()
          .describe(
            'Run with a visible browser window. Omitting or setting false leaves playwright.config.ts intact — Playwright has no --no-headed flag, so false does not force headless when the config sets headed.'
          ),
        workers: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Number of parallel workers (positive integer).'),
        retries: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe('Maximum retry count for flaky tests; 0 disables retries.'),
        maxFailures: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Stop the run after this many failures.'),
        env: envField,
        trace: z
          .enum([
            'on',
            'off',
            'on-first-retry',
            'on-all-retries',
            'retain-on-failure',
            'retain-on-first-failure',
            'retain-on-failure-and-retries',
          ])
          .optional()
          .describe('Force Playwright tracing mode, overriding playwright.config.ts.'),
        detail: z
          .enum(RUN_TESTS_INPUT_DETAIL_LEVELS)
          .optional()
          .describe(
            'Response detail. Foreground: "summary" returns exitCode and stats only; "failures" (default) adds every unexpected test with its final error, plus flaky tests; "full" returns every test result for every project, including every final-attempt error in an errors array. Background (wait false): "progress" (default) returns runId, state, elapsedMs, progress, exitCode, error, stats, and signal when set; "full" adds tracking, pid, timestamps, timeoutMs, command, envKeys, and results.json metadata. "progress" is rejected for foreground runs; "summary" and "failures" are ignored for background runs.'
          ),
        pretty: prettyField,
      }),
    },
    async ({
      workingDirectory,
      spec,
      browser,
      tag,
      timeout,
      wait,
      updateSnapshots,
      headed,
      workers,
      retries,
      maxFailures,
      env,
      trace,
      detail,
      pretty,
    }) => {
      return withWorkingDir(config, workingDirectory, async (wd) => {
        const childEnv = validateEnvOverrides(config.allowedEnv, env);
        if ('error' in childEnv) return err(childEnv.error);

        const cmd = ['npx', 'playwright', 'test'];
        if (spec) {
          const specArg = resolveSpecArgument(wd.dir, spec);
          if (!specArg.ok) return specArg.response;
          cmd.push(specArg.arg);
        }
        if (browser) cmd.push('--project', browser);
        if (tag) cmd.push('--grep', tag);
        if (updateSnapshots) cmd.push('--update-snapshots', updateSnapshots);
        if (headed) cmd.push('--headed');
        if (workers !== undefined) cmd.push('--workers', String(workers));
        if (retries !== undefined) cmd.push('--retries', String(retries));
        if (maxFailures !== undefined) cmd.push('--max-failures', String(maxFailures));
        if (trace) cmd.push('--trace', trace);

        const effectiveTimeout = timeout ?? 300_000;
        if (wait === false) {
          const started = runTracker.startTrackedRun(
            cmd,
            wd.dir,
            effectiveTimeout,
            childEnv.env,
            childEnv.keys
          );
          if ('error' in started) return err(started.error);
          // "summary" and "failures" were accepted and ignored before background
          // detail existed, so they keep selecting the default.
          return ok(
            runTracker.runStatus(started.run, detail === 'full' ? 'full' : 'progress'),
            pretty
          );
        }

        if (detail === 'progress') {
          return err('detail "progress" applies only to background runs (wait: false).');
        }

        const result = runPlaywright(cmd, wd.dir, effectiveTimeout, childEnv.env);
        const failure = spawnFailure(
          result,
          `Playwright test run exceeded the ${effectiveTimeout}ms timeout and was killed.`
        );
        if (failure) return failure;

        const report = readReportOrError(config, wd.dir, {
          missing: `Test run completed but results.json was not found.\nstderr: ${result.stderr ?? ''}`,
          invalid: (error) =>
            `Test run completed but results.json was invalid: ${error}\nstderr: ${result.stderr ?? ''}`,
        });
        if (!report.ok) return report.response;

        return ok(
          summarizeRunReport(report.report, result.status ?? -1, detail ?? 'failures'),
          pretty
        );
      });
    }
  );

  server.registerTool(
    'get_run_status',
    {
      description:
        'Return status for a tracked Playwright run. Pass runId for a specific background run, or omit it to inspect the latest tracked run for a workingDirectory. If no tracked run exists, returns idle with the saved report stats; pass detail "full" for results.json metadata. It does not inspect unrelated OS processes.',
      inputSchema: z.object({
        workingDirectory: runStatusWorkingDirectoryField,
        runId: z
          .string()
          .optional()
          .describe('Run identifier returned by run_tests with wait=false.'),
        detail: z
          .enum(RUN_STATUS_DETAIL_LEVELS)
          .default('progress')
          .describe(
            '"progress" (default): runId, state, elapsedMs, progress, exitCode, error, stats, and signal when a signal ended the run. "full": adds tracking, pid, timestamps, timeoutMs, command, envKeys, and results.json metadata.'
          ),
        pretty: prettyField,
      }),
    },
    async ({ workingDirectory, runId, detail, pretty }) => {
      if (runId) {
        const run = runTracker.getRun(runId);
        if (!run) return err(`Unknown runId: ${runId}`);
        if (workingDirectory !== undefined) {
          return withWorkingDir(config, workingDirectory, (wd) => {
            if (wd.dir !== run.cwd) {
              return err(
                `workingDirectory "${wd.dir}" does not match runId ${runId} workingDirectory "${run.cwd}".`
              );
            }
            return ok(runTracker.runStatus(run, detail), pretty);
          });
        }
        return ok(runTracker.runStatus(run, detail), pretty);
      }

      return withWorkingDir(config, workingDirectory, (wd) => {
        const run = runTracker.latestRunForDir(wd.dir);
        return ok(
          run ? runTracker.runStatus(run, detail) : runTracker.idleStatus(wd.dir, detail),
          pretty
        );
      });
    }
  );

  server.registerTool(
    'get_failed_tests',
    {
      description:
        'Return tests with an unexpected outcome in the last run, including unexpected passes of test.fail() tests, grouped by spec with the affected projects, error messages, and attachment names. Expected failures, skipped tests, and tests that pass on retry are omitted.',
      inputSchema: z.object({
        workingDirectory: workingDirectoryField,
        detail: z
          .enum(['brief', 'full'])
          .default('brief')
          .describe(
            '"brief" (default) returns the first error as plain text and attachment names. "full" returns every final-attempt error in an errors array with original formatting, plus available attachment paths.'
          ),
        pretty: prettyField,
      }),
    },
    async ({ workingDirectory, detail, pretty }) => {
      return withWorkingDir(config, workingDirectory, (wd) => {
        const report = readReportOrError(config, wd.dir, LAST_REPORT_MESSAGES);
        if (!report.ok) return report.response;

        const failed = collectSpecs(report.report.suites).flatMap(({ spec, file }) => {
          // The per-project outcome distinguishes expected failures and unexpected passes.
          const failures = spec.tests
            .filter((test) => test.status === 'unexpected')
            .map((test) => {
              const last = test.results.at(-1);
              const error = resultErrorText(last);
              return {
                project: test.projectName,
                status: last?.status ?? 'unknown',
                // Full detail lists every error; brief keeps only the first, as plain text.
                ...(detail === 'full'
                  ? { errors: resultErrorTexts(last) }
                  : { error: error === null ? null : stripVTControlCharacters(error) }),
                attachments: (last?.attachments ?? []).map(({ name, path }) =>
                  detail === 'full' ? { name, path } : { name }
                ),
              };
            });
          return failures.length === 0 ? [] : [{ title: spec.title, file, failures }];
        });

        return ok({ failedCount: failed.length, tests: failed }, pretty);
      });
    }
  );

  server.registerTool(
    'get_test_attachment',
    {
      description:
        'Read the content of a named attachment for a specific test from the last run. Returns an ambiguity error listing up to 10 matches, plus a count of the rest, when several projects or files match; pass project and/or file to select one.',
      inputSchema: z.object({
        workingDirectory: workingDirectoryField,
        testTitle: z.string().describe('Exact test title as shown in the report'),
        attachmentName: z.string().describe('Attachment name, e.g. "AI diagnosis", "DOM"'),
        project: z
          .string()
          .optional()
          .describe(
            'Playwright project name, as in the "project" field of get_failed_tests. Selects one match when several projects have a matching attachment; combine with file if needed.'
          ),
        file: z
          .string()
          .optional()
          .describe(
            'Spec file, as in the "file" field of get_failed_tests. Selects one match when tests in several files share the title; combine with project if needed.'
          ),
        pretty: prettyField,
      }),
    },
    async ({ workingDirectory, testTitle, attachmentName, project, file, pretty }) => {
      return withWorkingDir(config, workingDirectory, (wd) => {
        const report = readReportOrError(config, wd.dir, LAST_REPORT_MESSAGES);
        if (!report.ok) return report.response;

        const specs = collectSpecs(report.report.suites).filter(
          (s) => s.spec.title === testTitle && (file === undefined || s.file === file)
        );
        if (specs.length === 0)
          return err(
            `Test not found in last report: "${testTitle}"` +
              (file === undefined ? '' : ` in file "${file}"`)
          );

        // Check every match before choosing one, so a request that fits more
        // than one project or file fails loudly instead of returning whichever
        // attachment comes first in the report. A match counts only once it has
        // actually been read; one that is refused or fails mid-read never makes
        // the request ambiguous. Two successful reads settle ambiguity, so later
        // matches are only checked, not read, and at most two files are read.
        const readable: Array<{ project: string; file: string }> = [];
        const filesByProject = new Map<string, Set<string>>();
        let indistinguishable = false;
        let content: Buffer | null = null;
        let reads = 0;
        let firstRejection: string | null = null;
        for (const { spec, file: specFile } of specs) {
          for (const test of spec.tests) {
            if (project !== undefined && test.projectName !== project) continue;
            // A result can hold several attachments with the same name.
            for (const attachment of test.results.at(-1)?.attachments ?? []) {
              if (attachment.name !== attachmentName || !attachment.path) continue;
              const check = checkAttachment(
                wd.dir,
                attachmentName,
                attachment.contentType,
                attachment.path
              );
              if (check === null) continue;
              if (!check.ok) {
                firstRejection ??= check.error;
                continue;
              }
              if (reads < 2) {
                let read: Buffer | null;
                try {
                  read = readUpTo(check.fd, MAX_ATTACHMENT_BYTES);
                } catch (e) {
                  const code = (e as NodeJS.ErrnoException).code ?? 'unknown';
                  firstRejection ??= `Attachment "${attachmentName}" path "${attachment.path}" cannot be read (${code}).`;
                  continue;
                } finally {
                  closeSync(check.fd);
                }
                // The file grew past the limit after its size was checked.
                if (read === null) {
                  firstRejection ??= `Attachment "${attachmentName}" is too large to return inline (more than ${MAX_ATTACHMENT_BYTES} bytes).`;
                  continue;
                }
                reads++;
                content ??= read;
              } else {
                closeSync(check.fd);
              }
              readable.push({ project: test.projectName, file: specFile });
              const files = filesByProject.get(test.projectName) ?? new Set<string>();
              if (files.has(specFile)) indistinguishable = true;
              filesByProject.set(test.projectName, files.add(specFile));
            }
          }
        }

        // With nothing readable, report the first refusal in report order.
        if (content === null) {
          if (firstRejection) return err(firstRejection);
          const selectorText = [
            ...(project === undefined ? [] : [`project "${project}"`]),
            ...(file === undefined ? [] : [`file "${file}"`]),
          ].join(', ');
          return err(
            `Attachment "${attachmentName}" not found for test "${testTitle}"` +
              (selectorText ? ` (${selectorText}).` : '.')
          );
        }
        if (readable.length > 1) {
          const listed = readable
            .slice(0, MAX_LISTED_MATCHES)
            .map((c) => `project "${c.project}" in file "${c.file}"`)
            .join('; ');
          const omitted = readable.length - MAX_LISTED_MATCHES;
          return err(
            `Attachment "${attachmentName}" for test "${testTitle}" is ambiguous: ` +
              `${readable.length} matches (${listed}${omitted > 0 ? `; ...and ${omitted} more` : ''}). ` +
              (indistinguishable
                ? 'Some matches share the same project and file, so project and file cannot select one; give the tests or attachments unique names.'
                : 'Pass project and/or file to select one.')
          );
        }

        const [match] = readable;
        return ok(
          {
            testTitle,
            project: match.project,
            file: match.file,
            attachmentName,
            content: content.toString('utf8'),
          },
          pretty
        );
      });
    }
  );

  server.registerTool(
    'list_tests',
    {
      description:
        'List tests without running them. By default returns each test once with its spec file, enclosing describe suites, and tags; set detail to "full" for the same inventory as "npx playwright test --list", with one entry per project plus line and column. project, spec, grep, and grepInvert filter like the Playwright CLI and can be combined.',
      inputSchema: z.object({
        workingDirectory: workingDirectoryField,
        tag: z
          .string()
          .optional()
          .describe('Filter by tag, e.g. @smoke. Cannot be combined with grep.'),
        project: z
          .union([z.string(), z.array(z.string()).min(1)])
          .optional()
          .describe(
            'Playwright project name, or an array of names. Case-insensitive; "*" is a wildcard, e.g. "Desktop *". Dependencies of the selected projects are listed too, as in the CLI.'
          ),
        spec: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Spec file filter, as in the CLI: a regular expression matched against the absolute file path, optionally followed by :line or :line:column, e.g. "checkout.spec.ts" or "checkout.spec.ts:12".'
          ),
        grep: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Only list tests matching this regular expression (CLI --grep). It is matched against the project name, file, describe titles, test title, and tags joined by spaces.'
          ),
        grepInvert: z
          .string()
          .min(1)
          .optional()
          .describe('Only list tests that do not match this regular expression (--grep-invert).'),
        detail: z
          .enum(['brief', 'full'])
          .default('brief')
          .describe(
            '"brief" (default) lists each test once across projects with title, file, suites, and tags. "full" lists every project occurrence and adds project, line, column, logicalTestCount, and fileCount.'
          ),
        timeout: z
          .number()
          .int()
          .positive()
          .default(30_000)
          .describe('Timeout in milliseconds for test discovery. Defaults to 30000.'),
        env: envField,
        pretty: prettyField,
      }),
    },
    async ({
      workingDirectory,
      tag,
      project,
      spec,
      grep,
      grepInvert,
      detail,
      timeout,
      env,
      pretty,
    }) => {
      // Playwright keeps only the last --grep, so one of the two would be ignored.
      if (tag && grep) {
        return err(
          'Pass either tag or grep, not both. To match a tag and a title, use grep alone.'
        );
      }
      return withWorkingDir(config, workingDirectory, (wd) => {
        const childEnv = validateEnvOverrides(config.allowedEnv, env);
        if ('error' in childEnv) return err(childEnv.error);

        const result = runPlaywright(
          buildListTestsCmd({ tag, project, spec, grep, grepInvert }),
          wd.dir,
          timeout,
          childEnv.env
        );
        const failure = spawnFailure(
          result,
          `Listing Playwright tests exceeded the ${timeout}ms timeout and was killed.`
        );
        if (failure) return failure;

        const stdout = result.stdout ?? '';
        // Requests that predate CLI-equivalent discovery return whatever was
        // listed, even when Playwright fails, e.g. because no test has the tag.
        const cliSemantics =
          detail === 'full' ||
          [project, spec, grep, grepInvert].some((filter) => filter !== undefined);
        if (cliSemantics && result.status !== 0) {
          const errors = listErrorTexts(stdout);
          const reason = errors.length > 0 ? errors.join('\n') : (result.stderr ?? '');
          return err(
            `Playwright test discovery failed (exit code ${result.status}): ${stripVTControlCharacters(reason).trim()}`
          );
        }

        try {
          if (detail === 'full') return ok(parseFullListJson(stdout), pretty);
          const tests = parseListJson(stdout, cliSemantics);
          return ok({ count: tests.length, tests }, pretty);
        } catch (e) {
          return err(
            `Failed to parse Playwright --list JSON output: ${errorMessage(e)}\nstderr: ${result.stderr ?? ''}`
          );
        }
      });
    }
  );

  return server;
}
