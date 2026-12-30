import { indexedColumns, toCsv, type Cell, type Column } from './csv.js';
import type { groupFailures } from './failure-groups.js';
import type {
  parseFullListJson,
  parseListSummaryJson,
  ListedTest,
  PwReport,
  summarizeFailures,
  summarizeReport,
  summarizeRunReport,
} from './results.js';
import type { RunTracker } from './run-tracker.js';

type FailuresReport = ReturnType<typeof summarizeFailures>;
type FullReport = ReturnType<typeof summarizeReport>;
type FullRunStatus = ReturnType<RunTracker['runStatus']> | ReturnType<RunTracker['idleStatus']>;

/** Pagination fields are present only when a page was requested; `total` counts the selected tests. */
export interface FailedTestsResponse {
  failedCount: number;
  total?: number;
  offset?: number;
  limit?: number | null;
  nextOffset?: number | null;
  tests: Array<{
    title: string;
    file: string;
    failures: Array<{
      id?: string;
      project: string;
      status: string;
      error?: string | null;
      errors?: string[];
      attachments: Array<{ name: string; path?: string }>;
    }>;
  }>;
}

export interface FailureGroupsResponse {
  failedCount: number;
  groups: ReturnType<typeof groupFailures>;
}

export interface AttachmentResponse {
  testTitle: string;
  project: string;
  file: string;
  attachmentName: string;
  content: string;
}

export type ListTestsResponse =
  | { count: number; tests: ListedTest[] }
  | ReturnType<typeof parseFullListJson>
  | ReturnType<typeof parseListSummaryJson>;

/** A column that describes the whole response; repeating it on every row would waste tokens. */
function shared<Row>(name: string, value: Cell): Column<Row> {
  return { name, value: () => value, firstRowOnly: true };
}

/** An empty result still gets one row, so that the shared columns carry the summary. */
function orBlankRow<Row extends object>(rows: Row[]): Array<Partial<Row>> {
  return rows.length > 0 ? rows : [{}];
}

function statsColumns<Row>(stats: PwReport['stats'] | null): Array<Column<Row>> {
  return [
    shared('expected', stats?.expected),
    shared('unexpected', stats?.unexpected),
    shared('flaky', stats?.flaky),
    shared('skipped', stats?.skipped),
    // Not `duration`, which is the duration of a single result.
    shared('runDuration', stats?.duration),
  ];
}

/**
 * One row per item nested in each test. Title and file normally tell the tests
 * apart; when they do not, `testIndex` keeps the grouping the JSON expresses.
 */
function flattenTests<Test extends { title: string; file: string }, Item extends object>(
  tests: Test[],
  items: (test: Test) => Item[]
) {
  const rows = orBlankRow(
    tests.flatMap((test, index) =>
      orBlankRow(items(test)).map((item) => ({ test, testIndex: index + 1, item }))
    )
  );
  const identities = new Set(tests.map(({ title, file }) => JSON.stringify([title, file])));
  const testIndex: Array<Column<(typeof rows)[number]>> =
    identities.size === tests.length ? [] : [{ name: 'testIndex', value: (row) => row.testIndex }];
  return { rows, testIndex };
}

function failuresCsv({ exitCode, stats, failures, flaky = [] }: FailuresReport): string {
  type Selected = Partial<
    Omit<FailuresReport['failures'][number], 'status'> & { status: string; retries: number }
  >;
  const rows: Selected[] = orBlankRow<Selected>([
    ...failures,
    ...flaky.map((test) => ({ ...test, status: 'flaky' })),
  ]);
  return toCsv(
    [
      shared('exitCode', exitCode),
      ...statsColumns<Selected>(stats),
      { name: 'title', value: (row) => row.title },
      { name: 'file', value: (row) => row.file },
      { name: 'line', value: (row) => row.line },
      { name: 'project', value: (row) => row.project },
      { name: 'status', value: (row) => row.status },
      { name: 'retries', value: (row) => row.retries },
      { name: 'error', value: (row) => row.error },
    ],
    rows
  );
}

function fullReportCsv({ exitCode, stats, tests }: FullReport): string {
  const { rows, testIndex } = flattenTests(tests, (test) => test.results);
  return toCsv(
    [
      shared('exitCode', exitCode),
      ...statsColumns<(typeof rows)[number]>(stats),
      ...testIndex,
      { name: 'title', value: (row) => row.test?.title },
      { name: 'file', value: (row) => row.test?.file },
      { name: 'ok', value: (row) => row.test?.ok },
      { name: 'project', value: (row) => row.item?.project },
      { name: 'status', value: (row) => row.item?.status },
      { name: 'duration', value: (row) => row.item?.duration },
      ...indexedColumns(rows, (row) => row.item?.errors, { error: (error) => error }),
    ],
    rows
  );
}

export function runReportCsv(report: ReturnType<typeof summarizeRunReport>): string {
  if ('failures' in report) return failuresCsv(report);
  if ('tests' in report) return fullReportCsv(report);
  return toCsv([shared('exitCode', report.exitCode), ...statsColumns(report.stats)], [{}]);
}

export function runStatusCsv(status: FullRunStatus): string {
  const row = [{}];
  const processColumns: Array<Column<object>> =
    'tracking' in status
      ? [
          shared('tracking', status.tracking),
          shared('pid', status.pid),
          shared('startedAt', status.startedAt),
          shared('completedAt', status.completedAt),
          shared('timeoutMs', status.timeoutMs),
          shared('executable', status.command?.executable),
          ...indexedColumns(row, () => status.command?.args, { arg: (arg) => arg }),
          shared('cwd', status.command?.cwd),
          ...indexedColumns(row, () => ('envKeys' in status ? status.envKeys : []), {
            envKey: (key) => key,
          }),
          shared('resultsPath', status.resultsFile.path),
          shared('resultsExists', status.resultsFile.exists),
          shared('resultsMtimeMs', status.resultsFile.mtimeMs),
          shared('resultsSize', status.resultsFile.size),
          shared('resultsUpdatedAfterStart', status.resultsFile.updatedAfterStart),
        ]
      : [];
  return toCsv(
    [
      shared('runId', status.runId),
      shared('state', status.state),
      shared('elapsedMs', status.elapsedMs),
      shared('current', status.progress.current),
      shared('total', status.progress.total),
      shared('exitCode', status.exitCode),
      shared('signal', status.signal),
      shared('error', status.error),
      ...statsColumns(status.stats),
      ...processColumns,
    ],
    row
  );
}

export function failedTestsCsv({
  failedCount,
  total,
  offset,
  limit,
  nextOffset,
  tests,
}: FailedTestsResponse): string {
  const { rows, testIndex } = flattenTests(tests, (test) => test.failures);
  return toCsv(
    [
      shared('failedCount', failedCount),
      shared('total', total),
      shared('offset', offset),
      shared('limit', limit),
      shared('nextOffset', nextOffset),
      { name: 'id', value: (row) => row.item?.id },
      ...testIndex,
      { name: 'title', value: (row) => row.test?.title },
      { name: 'file', value: (row) => row.test?.file },
      { name: 'project', value: (row) => row.item?.project },
      { name: 'status', value: (row) => row.item?.status },
      { name: 'error', value: (row) => row.item?.error },
      ...indexedColumns(rows, (row) => row.item?.errors, { error: (error) => error }),
      ...indexedColumns(rows, (row) => row.item?.attachments, {
        attachment: ({ name }) => name,
        attachmentPath: ({ path }) => path,
      }),
    ],
    rows
  );
}

export function failureGroupsCsv({ failedCount, groups }: FailureGroupsResponse): string {
  return toCsv(
    [
      shared('failedCount', failedCount),
      { name: 'groupId', value: (row) => row.groupId },
      { name: 'count', value: (row) => row.count },
      { name: 'project', value: (row) => row.project },
      { name: 'status', value: (row) => row.status },
      { name: 'error', value: (row) => row.error },
      { name: 'distinctErrors', value: (row) => row.distinctErrors },
      { name: 'varyingExpected', value: (row) => row.varying?.expected },
      { name: 'varyingReceived', value: (row) => row.varying?.received },
      { name: 'varyingDiff', value: (row) => row.varying?.diff },
      { name: 'varyingUrls', value: (row) => row.varying?.urls },
      { name: 'varyingCallLog', value: (row) => row.varying?.callLog },
      { name: 'varyingSpacing', value: (row) => row.varying?.spacing },
      { name: 'exampleId', value: (row) => row.exampleId },
      { name: 'withAdditionalErrors', value: (row) => row.withAdditionalErrors },
      { name: 'additionalErrorId', value: (row) => row.additionalErrorId },
      { name: 'missingFirstError', value: (row) => row.missingFirstError },
      { name: 'missingFirstErrorId', value: (row) => row.missingFirstErrorId },
    ],
    orBlankRow(groups)
  );
}

export function attachmentCsv(attachment: AttachmentResponse): string {
  return toCsv(
    [
      { name: 'testTitle', value: (row) => row.testTitle },
      { name: 'project', value: (row) => row.project },
      { name: 'file', value: (row) => row.file },
      { name: 'attachmentName', value: (row) => row.attachmentName },
      // The response is a single record, so escaping newlines would only cost tokens.
      { name: 'content', value: (row) => row.content, multiline: true },
    ],
    [attachment]
  );
}

export function listTestsCsv(response: ListTestsResponse): string {
  if ('files' in response) {
    // When no project has a name, e.g. because none are configured, the column would say nothing.
    const hasNames = response.files.some(({ project }) => project !== '');
    return toCsv(
      [
        shared('count', response.count),
        shared('logicalTestCount', response.logicalTestCount),
        shared('fileCount', response.fileCount),
        { name: 'project', value: (row) => (hasNames ? row.project : null) },
        { name: 'file', value: (row) => row.file },
        { name: 'tests', value: (row) => row.tests },
      ],
      orBlankRow(response.files)
    );
  }
  if ('logicalTestCount' in response) {
    const rows = orBlankRow(response.tests);
    return toCsv(
      [
        shared('count', response.count),
        shared('logicalTestCount', response.logicalTestCount),
        shared('fileCount', response.fileCount),
        { name: 'project', value: (row) => row.project },
        { name: 'file', value: (row) => row.file },
        { name: 'line', value: (row) => row.line },
        { name: 'column', value: (row) => row.column },
        { name: 'specFile', value: (row) => row.specFile },
        { name: 'title', value: (row) => row.title },
        ...describeAndTagColumns(rows),
      ],
      rows
    );
  }
  const rows = orBlankRow(response.tests);
  return toCsv(
    [
      shared('count', response.count),
      { name: 'title', value: (row) => row.title },
      { name: 'file', value: (row) => row.file },
      ...describeAndTagColumns(rows),
    ],
    rows
  );
}

function describeAndTagColumns<Row extends { suites?: string[]; tags?: string[] }>(
  rows: Row[]
): Array<Column<Row>> {
  return [
    ...indexedColumns(rows, (row) => row.suites, { suite: (suite) => suite }),
    ...indexedColumns(rows, (row) => row.tags, { tag: (tag) => tag }),
  ];
}
