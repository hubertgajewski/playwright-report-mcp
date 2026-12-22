import { readFileSync, statSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { errorMessage } from './errors.js';

const PW_RESULT_STATUSES = ['passed', 'failed', 'skipped', 'timedOut', 'interrupted'] as const;
const PW_TEST_STATUSES = ['expected', 'unexpected', 'flaky', 'skipped'] as const;

const AttachmentSchema = z.object({
  name: z.string(),
  contentType: z.string(),
  path: z.string().optional(),
});

const ResultStatusSchema = z.enum(PW_RESULT_STATUSES);
const TestStatusSchema = z.enum(PW_TEST_STATUSES);

const ResultSchema = z.object({
  status: ResultStatusSchema,
  duration: z.number(),
  error: z
    .object({
      message: z.string().optional(),
      // Set instead of `message` when a test throws something that is not an Error.
      value: z.string().optional(),
    })
    .optional(),
  // Every error for the attempt, in order; `error` holds only the first.
  errors: z.array(z.object({ message: z.string().optional() })).optional(),
  attachments: z.array(AttachmentSchema).default([]),
});

const TestSchema = z.object({
  projectName: z.string(),
  status: TestStatusSchema,
  results: z.array(ResultSchema).default([]),
});

const SpecSchema = z.object({
  title: z.string(),
  file: z.string(),
  line: z.number(),
  ok: z.boolean(),
  tags: z.array(z.string()).optional(),
  tests: z.array(TestSchema).default([]),
});

type SuiteSchemaOutput<TSpec, THasTitle extends boolean> = {
  file?: string;
  specs: TSpec[];
  suites?: Array<SuiteSchemaOutput<TSpec, THasTitle>>;
} & (THasTitle extends true ? { title: string } : { title?: string });

function createSuiteSchema<TSpecSchema extends z.ZodType, THasTitle extends boolean>(
  specSchema: TSpecSchema,
  includeTitle: THasTitle
): z.ZodType<SuiteSchemaOutput<z.infer<TSpecSchema>, THasTitle>> {
  type SuiteOutput = SuiteSchemaOutput<z.infer<TSpecSchema>, THasTitle>;
  let suiteSchema: z.ZodType<SuiteOutput>;
  suiteSchema = z.lazy(() => {
    return z.object({
      title: includeTitle ? z.string() : z.string().optional(),
      file: z.string().optional(),
      specs: z.array(specSchema).default([]),
      suites: z.array(suiteSchema).optional(),
    }) as z.ZodType<SuiteOutput>;
  });
  return suiteSchema;
}

const SuiteSchema = createSuiteSchema(SpecSchema, true);

const ReportSchema = z.object({
  suites: z.array(SuiteSchema),
  stats: z.object({
    expected: z.number(),
    unexpected: z.number(),
    flaky: z.number().optional(),
    skipped: z.number(),
    duration: z.number(),
  }),
});

const ListSpecSchema = z.object({
  title: z.string(),
  line: z.number(),
  tags: z.array(z.string()).optional(),
});

const ListSuiteSchema = createSuiteSchema(ListSpecSchema, false);

const ListReportSchema = z.object({
  suites: z.array(ListSuiteSchema).optional().default([]),
});

// ---------- types (subset of Playwright JSON reporter output) ----------

export type PwAttachment = z.infer<typeof AttachmentSchema>;
export type PwResultStatus = z.infer<typeof ResultStatusSchema>;
export type PwResult = z.infer<typeof ResultSchema>;
export type PwTestStatus = z.infer<typeof TestStatusSchema>;
export type PwTest = z.infer<typeof TestSchema>;
export type PwSpec = z.infer<typeof SpecSchema>;
export type PwSuite = z.infer<typeof SuiteSchema>;
export type PwReport = z.infer<typeof ReportSchema>;

export interface ResultsFileStatus {
  path: string;
  exists: boolean;
  mtimeMs: number | null;
  size: number | null;
  updatedAfterStart: boolean | null;
}

export interface ResultsPathConfig {
  resultsFileOverride: string | null;
}

export type ReadLastReportResult =
  | { ok: true; report: PwReport }
  | { ok: false; reason: 'missing'; path: string }
  | { ok: false; reason: 'invalid'; path: string; error: string };

interface SuiteNode<TSpec> {
  title?: string;
  file?: string;
  specs?: TSpec[];
  suites?: Array<SuiteNode<TSpec>>;
}

export function resultsFileFor(config: ResultsPathConfig, dir: string): string {
  return config.resultsFileOverride ?? join(dir, 'test-results', 'results.json');
}

function isMissingFileError(e: unknown): boolean {
  if (!(e instanceof Error) || !Object.prototype.hasOwnProperty.call(e, 'code')) return false;
  const code = (e as { code?: unknown }).code;
  return typeof code === 'string' && code === 'ENOENT';
}

export function readLastReportResult(config: ResultsPathConfig, dir: string): ReadLastReportResult {
  const path = resultsFileFor(config, dir);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (isMissingFileError(e)) return { ok: false, reason: 'missing', path };
    return { ok: false, reason: 'invalid', path, error: errorMessage(e) };
  }

  try {
    const parsed: unknown = JSON.parse(text);
    return { ok: true, report: ReportSchema.parse(parsed) };
  } catch (e) {
    return { ok: false, reason: 'invalid', path, error: errorMessage(e) };
  }
}

export function readLastReport(config: ResultsPathConfig, dir: string): PwReport | null {
  const result = readLastReportResult(config, dir);
  return result.ok ? result.report : null;
}

/**
 * Yields each spec with its file and the titles of its enclosing `describe`
 * suites, outermost first. Top-level suites are Playwright's per-file suites,
 * so their titles (the file path) are not part of `suites`.
 */
function* walkSuiteSpecs<TSpec>(
  suites: Array<SuiteNode<TSpec>>,
  filePath = ''
): Generator<{ spec: TSpec; file: string; suites: string[] }> {
  const stack = suites
    .map((suite) => ({ suite, filePath, titlePath: null as string[] | null }))
    .reverse();

  while (stack.length > 0) {
    const { suite, filePath: inheritedFile, titlePath: parentPath } = stack.pop()!;
    const file = suite.file ?? inheritedFile;
    const titlePath = parentPath === null ? [] : [...parentPath, suite.title ?? ''];
    const nestedSuites = suite.suites ?? [];

    for (const spec of suite.specs ?? []) {
      yield { spec, file, suites: titlePath };
    }

    for (let i = nestedSuites.length - 1; i >= 0; i--) {
      stack.push({ suite: nestedSuites[i], filePath: file, titlePath });
    }
  }
}

/** Flatten nested suites into a list of specs with their file paths. */
export function collectSpecs(
  suites: PwSuite[],
  filePath = ''
): Array<{ spec: PwSpec; file: string }> {
  return Array.from(walkSuiteSpecs(suites, filePath), ({ spec, file }) => ({ spec, file }));
}

/** Playwright sets `message` for thrown Errors and `value` for any other thrown value. */
export function resultErrorText(result: PwResult | undefined): string | null {
  return result?.error?.message ?? result?.error?.value ?? null;
}

/**
 * Every error message for an attempt, in Playwright's order and formatting.
 * When no `errors` entry has a message, falls back to the singular error.
 */
export function resultErrorTexts(result: PwResult | undefined): string[] {
  const messages = (result?.errors ?? []).flatMap(({ message }) =>
    message === undefined ? [] : [message]
  );
  if (messages.length > 0) return messages;
  const error = resultErrorText(result);
  return error === null ? [] : [error];
}

export function summarizeReport(report: PwReport, exitCode: number) {
  const specs = collectSpecs(report.suites);
  const summary = specs.map(({ spec: s, file }) => ({
    title: s.title,
    file,
    // Playwright may keep the first project's ok flag when it merges matching specs.
    ok: !s.tests.some((test) => test.status === 'unexpected'),
    // results.at(-1) = final retry attempt - authoritative outcome when Playwright retries are configured
    results: s.tests.map((t) => {
      const last = t.results.at(-1);
      return {
        project: t.projectName,
        status: last?.status ?? 'unknown',
        duration: last?.duration ?? 0,
        errors: resultErrorTexts(last),
      };
    }),
  }));

  return { exitCode, stats: report.stats, tests: summary };
}

export const RUN_TESTS_DETAIL_LEVELS = ['summary', 'failures', 'full'] as const;
export type RunTestsDetail = (typeof RUN_TESTS_DETAIL_LEVELS)[number];

/**
 * Classify by Playwright's per-test outcome (`test.status`), not the final
 * attempt status: an expected failure (`test.fail()`) ends in `failed` but is
 * `expected`, an unexpected pass ends in `passed` but is `unexpected`, and a
 * recovered retry ends in `passed` but is `flaky`.
 */
export function summarizeFailures(report: PwReport, exitCode: number) {
  type TestRef = { title: string; file: string; line: number; project: string };
  const failures: Array<TestRef & { status: string; error: string | null }> = [];
  const flaky: Array<TestRef & { retries: number }> = [];

  // Use spec.file, not the enclosing suite's file: `line` is the spec's own
  // location, which can be in a helper file that declares the test.
  for (const { spec } of walkSuiteSpecs(report.suites)) {
    for (const test of spec.tests) {
      const base = {
        title: spec.title,
        file: spec.file,
        line: spec.line,
        project: test.projectName,
      };
      if (test.status === 'unexpected') {
        const last = test.results.at(-1);
        failures.push({
          ...base,
          status: last?.status ?? 'unknown',
          error: resultErrorText(last),
        });
      } else if (test.status === 'flaky') {
        flaky.push({ ...base, retries: Math.max(test.results.length - 1, 0) });
      }
    }
  }

  return { exitCode, stats: report.stats, failures, ...(flaky.length > 0 ? { flaky } : {}) };
}

export function summarizeRunReport(report: PwReport, exitCode: number, detail: RunTestsDetail) {
  switch (detail) {
    case 'summary':
      return { exitCode, stats: report.stats };
    case 'failures':
      return summarizeFailures(report, exitCode);
    case 'full':
      return summarizeReport(report, exitCode);
    default: {
      const unhandled: never = detail;
      throw new Error(`Unhandled run_tests detail: ${String(unhandled)}`);
    }
  }
}

export function resultsFileStatus(
  config: ResultsPathConfig,
  dir: string,
  startedAtMs?: number
): ResultsFileStatus {
  const resultsPath = resultsFileFor(config, dir);
  const st = statSync(resultsPath, { throwIfNoEntry: false });
  const updatedAfterStart =
    startedAtMs === undefined ? null : Boolean(st && st.mtimeMs >= startedAtMs);

  return {
    path: resultsPath,
    exists: Boolean(st),
    mtimeMs: st?.mtimeMs ?? null,
    size: st?.size ?? null,
    updatedAfterStart,
  };
}

export function buildListTestsCmd(tag?: string): string[] {
  const cmd = ['npx', 'playwright', 'test', '--list', '--reporter=json'];
  if (tag) cmd.push('--grep', tag);
  return cmd;
}

/**
 * Extract a balanced JSON object from stdout. The JSON reporter writes `{` at
 * column 0; we scan forward tracking string state and brace depth so that any
 * trailing warnings Playwright prints after the report don't poison the slice.
 */
function extractJsonObject(stdout: string): string {
  const start = stdout.search(/^\{/m);
  if (start < 0) throw new Error('Playwright --list output contained no JSON object.');
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < stdout.length; i++) {
    const c = stdout[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (c === '\\') {
      escape = true;
      continue;
    }
    if (c === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return stdout.slice(start, i + 1);
  }
  throw new Error('Playwright --list output had unbalanced JSON braces.');
}

export interface ListedTest {
  title: string;
  file: string;
  /** Enclosing `describe` titles, outermost first; empty for top-level tests. */
  suites: string[];
  tags: string[];
}

/**
 * Parse `npx playwright test --list --reporter=json` stdout into a list of
 * logical tests with @-prefixed tags, one entry per test across projects.
 * Dotenv/warning lines before or after the JSON body are tolerated; malformed
 * or missing JSON throws.
 */
export function parseListJson(stdout: string): ListedTest[] {
  const parsed: unknown = JSON.parse(extractJsonObject(stdout));
  const report = ListReportSchema.parse(parsed);

  // Tests generated in a loop share file, line and title, so the suite path is
  // what tells them apart. Repeats of the same key are per-project copies.
  const seen = new Set<string>();
  const tests: ListedTest[] = [];
  for (const { spec, file, suites } of walkSuiteSpecs(report.suites)) {
    const key = JSON.stringify([file, spec.line, suites, spec.title]);
    if (seen.has(key)) continue;
    seen.add(key);
    const tags = (spec.tags ?? []).map((t) => (t.startsWith('@') ? t : `@${t}`));
    tests.push({ title: spec.title, file, suites, tags });
  }
  return tests;
}
