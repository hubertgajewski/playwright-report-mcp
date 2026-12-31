import { createHash } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { join, posix } from 'path';
import { stripVTControlCharacters } from 'node:util';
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

const FullListReportSchema = z.object({
  config: z.object({ rootDir: z.string().optional() }).optional(),
  suites: z.array(
    createSuiteSchema(
      ListSpecSchema.extend({
        file: z.string(),
        column: z.number(),
        tests: z.array(z.object({ projectName: z.string(), projectId: z.string().optional() })),
      }),
      false
    )
  ),
});

// Fields the JSON reporter always writes, used to tell its report from logged JSON.
const ReportShapeSchema = z.object({
  config: z.object({}),
  suites: z.array(z.unknown()),
  stats: z.object({}),
});

const ListErrorsSchema = z.object({
  errors: z.array(
    z.object({
      message: z.string().optional(),
      value: z.string().optional(),
      location: z.object({ file: z.string(), line: z.number(), column: z.number() }).optional(),
    })
  ),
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
  | { ok: true; report: PwReport; reportId: string }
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

/** Identifies a saved report by its content, so any rerun changes it but a copy does not. */
function reportIdFor(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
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
    return { ok: true, report: ReportSchema.parse(parsed), reportId: reportIdFor(text) };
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
 *
 * `file` comes from the nearest suite, which is a helper file when a helper
 * declares the `describe`; `specFile` is always the per-file suite's file.
 */
function* walkSuiteSpecs<TSpec>(
  suites: Array<SuiteNode<TSpec>>,
  filePath = ''
): Generator<{ spec: TSpec; file: string; specFile: string; suites: string[] }> {
  const stack = suites
    .map((suite) => ({
      suite,
      filePath,
      specFile: suite.file ?? filePath,
      titlePath: null as string[] | null,
    }))
    .reverse();

  while (stack.length > 0) {
    const { suite, filePath: inheritedFile, specFile, titlePath: parentPath } = stack.pop()!;
    const file = suite.file ?? inheritedFile;
    const titlePath = parentPath === null ? [] : [...parentPath, suite.title ?? ''];
    const nestedSuites = suite.suites ?? [];

    for (const spec of suite.specs ?? []) {
      yield { spec, file, specFile, suites: titlePath };
    }

    for (let i = nestedSuites.length - 1; i >= 0; i--) {
      stack.push({ suite: nestedSuites[i], filePath: file, specFile, titlePath });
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

/**
 * The first error without terminal formatting, which costs many tokens and says nothing.
 * Playwright sets `message` for thrown Errors and `value` for any other thrown value.
 */
export function resultErrorText(result: PwResult | undefined): string | null {
  const error = result?.error?.message ?? result?.error?.value;
  return error === undefined ? null : stripVTControlCharacters(error);
}

/**
 * Every error message for an attempt, in Playwright's order, without terminal formatting.
 * When no `errors` entry has a message, falls back to the singular error.
 */
export function resultErrorTexts(result: PwResult | undefined): string[] {
  const messages = (result?.errors ?? []).flatMap(({ message }) =>
    message === undefined ? [] : [stripVTControlCharacters(message)]
  );
  if (messages.length > 0) return messages;
  const error = resultErrorText(result);
  return error === null ? [] : [error];
}

/**
 * Every spec with an unexpected outcome, in report order, with the final attempt
 * of each affected project. An `id` numbers the outcome within the whole report
 * and names the report, so it does not depend on which failures are returned.
 */
export function collectFailedSpecs(report: PwReport, reportId: string) {
  let count = 0;
  return collectSpecs(report.suites).flatMap(({ spec, file }) => {
    // The per-project outcome distinguishes expected failures and unexpected passes.
    const failures = spec.tests
      .filter((test) => test.status === 'unexpected')
      .map((test) => ({
        id: `F${++count}-${reportId}`,
        project: test.projectName,
        last: test.results.at(-1),
      }));
    return failures.length === 0 ? [] : [{ title: spec.title, file, failures }];
  });
}

/** Whether `id` has the form of a failure ID but names a report other than `reportId`. */
export function isStaleFailureId(id: string, reportId: string): boolean {
  const match = /^F[1-9]\d*-([0-9a-f]{8})$/.exec(id);
  return match !== null && match[1] !== reportId;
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

export interface ListTestsFilters {
  /** Passed as `--grep`, like `grep`; callers must not set both. */
  tag?: string;
  project?: string | string[];
  spec?: string;
  grep?: string;
  grepInvert?: string;
}

/** Playwright applies every filter itself, so results match its CLI. */
export function listTestsArgs(filters: ListTestsFilters = {}): string[] {
  const { tag, project = [], spec, grep, grepInvert } = filters;
  const args = ['test', '--list', '--reporter=json'];
  for (const name of [project].flat()) args.push('--project', name);
  const pattern = grep ?? tag;
  if (pattern) args.push('--grep', pattern);
  if (grepInvert) args.push('--grep-invert', grepInvert);
  // `--` keeps a pattern that starts with a dash from being parsed as an option.
  if (spec) args.push('--', spec);
  return args;
}

/** The equivalent command line. The server itself starts the CLI without `npx`. */
export function buildListTestsCmd(filters: ListTestsFilters = {}): string[] {
  return ['npx', 'playwright', ...listTestsArgs(filters)];
}

/**
 * Slice the balanced JSON object that opens at `start`, tracking string state
 * and brace depth so that text after the object is left out. Returns null when
 * the object never closes.
 */
function sliceJsonObject(stdout: string, start: number): string | null {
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
  return null;
}

// An unclosed `{` is scanned to the end of the output, so many of them would
// block the server. This allows several passes over the largest output.
const MAX_REPORT_SCAN_CHARS = 50_000_000;

/**
 * Find the JSON reporter's object in stdout. The reporter writes `{` at column
 * 0, but so can a config or spec file that logs JSON, so only an object with the
 * reporter's own top-level fields counts as the report. Playwright reports after
 * loading those files, so the search runs backwards and usually ends at the
 * first candidate. Without a report it throws, or returns another object if
 * `requireReport` is false and there is one.
 */
function findListReport(stdout: string, requireReport = true): unknown {
  const text = `\n${stdout}`;
  let fallback: unknown;
  let error: unknown;
  let scanned = 0;
  let newline = text.lastIndexOf('\n{');
  while (newline !== -1) {
    if (scanned > MAX_REPORT_SCAN_CHARS) {
      throw new Error(
        'Playwright --list output had too many unbalanced braces to find the report.'
      );
    }
    const json = sliceJsonObject(text, newline + 1);
    scanned += json?.length ?? text.length - newline;
    try {
      if (json === null) throw new Error('Playwright --list output had unbalanced JSON braces.');
      const value: unknown = JSON.parse(json);
      if (ReportShapeSchema.safeParse(value).success) return value;
      fallback = value;
    } catch (e) {
      error = e;
    }
    newline = newline === 0 ? -1 : text.lastIndexOf('\n{', newline - 1);
  }
  if (!requireReport && fallback !== undefined) return fallback;
  throw error ?? new Error('Playwright --list output contained no JSON test report.');
}

interface ListedTestIdentity {
  title: string;
  /** Enclosing `describe` titles, outermost first; empty for top-level tests. */
  suites: string[];
  tags: string[];
}

export interface ListedTest extends ListedTestIdentity {
  file: string;
}

export interface ListedProjectTest extends ListedTestIdentity {
  project: string;
  /** Where the test is declared: a helper file when a helper declares it. */
  file: string;
  line: number;
  column: number;
  /** The spec file that loaded the test; set only when it differs from `file`. */
  specFile?: string;
}

export interface ListedFile {
  project: string;
  file: string;
  tests: number;
}

function normalizeTags(tags: string[] = []): string[] {
  return tags.map((t) => (t.startsWith('@') ? t : `@${t}`));
}

/**
 * Identifies a logical test across projects. Tests generated in a loop share
 * file, line and title, so the suite path is what tells them apart.
 */
function logicalTestKey(file: string, line: number, suites: string[], title: string): string {
  return JSON.stringify([file, line, suites, title]);
}

/**
 * Parse `npx playwright test --list --reporter=json` stdout into a list of
 * logical tests with @-prefixed tags, one entry per test across projects.
 * Dotenv/warning lines before or after the JSON body are tolerated; malformed
 * or missing JSON throws. An object without `suites` is read as an empty report
 * unless `requireReport` is set.
 */
export function parseListJson(stdout: string, requireReport = false): ListedTest[] {
  const report = ListReportSchema.parse(findListReport(stdout, requireReport));

  const seen = new Set<string>();
  const tests: ListedTest[] = [];
  for (const { spec, file, suites } of walkSuiteSpecs(report.suites)) {
    const key = logicalTestKey(file, spec.line, suites, spec.title);
    if (seen.has(key)) continue;
    seen.add(key);
    tests.push({ title: spec.title, file, suites, tags: normalizeTags(spec.tags) });
  }
  return tests;
}

/**
 * Parse the same output as `parseListJson` into the inventory the CLI prints:
 * one entry per test and project, counted like the CLI's "Total" line.
 */
export function parseFullListJson(stdout: string) {
  return listProjectTests(FullListReportSchema.parse(findListReport(stdout)));
}

function listProjectTests(report: z.infer<typeof FullListReportSchema>) {
  const logicalTests = new Set<string>();
  const files = new Set<string>();
  const tests: ListedProjectTest[] = [];
  for (const { spec, specFile, suites } of walkSuiteSpecs(report.suites)) {
    logicalTests.add(logicalTestKey(specFile, spec.line, suites, spec.title));
    files.add(spec.file);
    // Playwright may or may not merge the projects of one test into one spec.
    for (const { projectName } of spec.tests) {
      tests.push({
        project: projectName,
        file: spec.file,
        line: spec.line,
        column: spec.column,
        ...(specFile === spec.file ? {} : { specFile }),
        suites,
        title: spec.title,
        tags: normalizeTags(spec.tags),
      });
    }
  }
  return { count: tests.length, logicalTestCount: logicalTests.size, fileCount: files.size, tests };
}

/** A `specFile` in a form that works as the `spec` filter once it is escaped. */
function filterableFile(specFile: string, rootDir: string | undefined): string {
  // Playwright matches the filter against absolute paths, which contain no "..".
  return rootDir !== undefined && specFile.startsWith('../')
    ? posix.join(rootDir, specFile)
    : specFile;
}

/**
 * Parse the same output as `parseFullListJson` into the number of tests per
 * project and spec file. `file` is the spec file that loads the tests, even when
 * a helper file declares them, because the `spec` filter selects spec files.
 */
export function parseListSummaryJson(stdout: string) {
  const report = FullListReportSchema.parse(findListReport(stdout));
  const { count, logicalTestCount, fileCount } = listProjectTests(report);

  const projects = new Map<string, Map<string, ListedFile>>();
  for (const { spec, specFile } of walkSuiteSpecs(report.suites)) {
    // Projects can share a name, or have none, so only the ID tells them apart.
    for (const { projectName: project, projectId = project } of spec.tests) {
      const files = projects.get(projectId) ?? new Map<string, ListedFile>();
      projects.set(projectId, files);
      const entry = files.get(specFile) ?? {
        project,
        file: filterableFile(specFile, report.config?.rootDir),
        tests: 0,
      };
      entry.tests++;
      files.set(specFile, entry);
    }
  }
  return {
    count,
    logicalTestCount,
    fileCount,
    files: Array.from(projects.values(), (files) => [...files.values()]).flat(),
  };
}

/** Errors in the `--list` report; empty when Playwright failed before reporting. */
export function listErrorTexts(stdout: string): string[] {
  try {
    return ListErrorsSchema.parse(findListReport(stdout)).errors.flatMap(
      ({ message, value, location }) => {
        const text = message ?? value;
        if (text === undefined) return [];
        return location
          ? `${text}\n    at ${location.file}:${location.line}:${location.column}`
          : text;
      }
    );
  } catch {
    return [];
  }
}
