import { writeFileSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { boolean, list, number, readCsv, type CsvRow } from './helpers/csv.js';
import {
  cleanupSpawnState,
  client,
  createSpawnControl,
  deleteReport,
  markReportUpdatedAfter,
  mockNextSpawn,
  resetSpawnState,
  resultsDir,
  setupMcpClient,
  spawnMock,
  spawnSyncMock,
  spawnSyncResult,
  stats,
  waitForRunEvents,
  writeCustomReport,
  writeDefaultReport,
  type TextContent,
} from './helpers/mcp.js';

setupMcpClient();

// Everything the escaping rules cover, including text that looks like an escape.
const TRICKY =
  '  \x1b[31mExpected: "a, b"\x1b[39m\r\nReceived:\t\'C:\\new\' \\n \\e \\u001b\u2028zażółć 🎭\n';
// TRICKY as an error message: only the real ANSI codes are gone, not the text that looks like one.
const TRICKY_ERROR =
  '  Expected: "a, b"\r\nReceived:\t\'C:\\new\' \\n \\e \\u001b\u2028zażółć 🎭\n';

// Windows does not allow quotes in file names.
const attachmentName = process.platform === 'win32' ? 'tricky, notes.txt' : 'tricky, "notes".txt';
const attachmentPath = join(resultsDir, attachmentName);
writeFileSync(attachmentPath, TRICKY);

function attempt(status: string, errors: string[] = [], attachments: unknown[] = []) {
  return {
    status,
    duration: 12.5,
    ...(errors.length > 0
      ? { error: { message: errors[0] }, errors: errors.map((message) => ({ message })) }
      : {}),
    attachments,
  };
}

function spec(title: string, line: number, tests: unknown[]) {
  return { title, file: 'tests/a, b.spec.ts', line, column: 3, ok: true, tags: [], tests };
}

const text = { name: 'notes', contentType: 'text/plain', path: attachmentPath };

const REPORT = {
  stats: { expected: 2, unexpected: 6, flaky: 1, skipped: 1, duration: 4321.5 },
  suites: [
    {
      title: 'a, b.spec.ts',
      file: 'tests/a, b.spec.ts',
      specs: [
        spec('passes', 1, [
          { projectName: 'Chromium', status: 'expected', results: [attempt('passed')] },
        ]),
        spec(TRICKY, 2, [
          {
            projectName: 'Chromium',
            status: 'unexpected',
            results: [attempt('failed', [TRICKY, '', 'third'], [text, { ...text, name: '' }])],
          },
          {
            projectName: '',
            status: 'unexpected',
            // An attachment recorded without a file has no path.
            results: [attempt('timedOut', ['only'], [{ name: 'no path', contentType: 'x/y' }])],
          },
        ]),
        // Two distinct tests that share a title and file, as describe blocks allow.
        spec('same title', 3, [
          { projectName: 'Chromium', status: 'unexpected', results: [attempt('failed', [''])] },
          { projectName: 'Firefox', status: 'unexpected', results: [attempt('passed')] },
        ]),
        spec('same title', 9, [
          { projectName: 'Webkit', status: 'unexpected', results: [] },
          { projectName: 'Chromium', status: 'unexpected', results: [attempt('failed')] },
        ]),
        spec('recovers', 12, [
          {
            projectName: 'Chromium',
            status: 'flaky',
            results: [attempt('failed', ['first']), attempt('passed')],
          },
        ]),
        spec('has no project', 15, []),
      ],
    },
  ],
};

const HEALTHY = { suites: [], stats: { expected: 0, unexpected: 0, skipped: 0, duration: 0 } };

async function call(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBeFalsy();
  return (result.content as TextContent[])[0].text;
}

async function both(name: string, args: Record<string, unknown> = {}, multiline = false) {
  const csv = await call(name, args);
  return {
    csv,
    ...readCsv(csv, multiline),
    json: JSON.parse(await call(name, { ...args, format: 'json' })),
  };
}

/** Whole-response values are written once, on the first row. */
function expectFirstRowOnly(rows: CsvRow[], columns: string[]) {
  for (const column of columns) {
    expect(rows.map((row) => row[column] !== null)).toEqual(rows.map((_, index) => index === 0));
  }
}

// The functions below rebuild a JSON response from its CSV rows, using only the
// documented columns, so equality proves that no information was lost.

function readStats(row: CsvRow) {
  if ((row.expected ?? null) === null) return null;
  return {
    expected: number(row.expected),
    unexpected: number(row.unexpected),
    ...((row.flaky ?? null) === null ? {} : { flaky: number(row.flaky) }),
    skipped: number(row.skipped),
    duration: number(row.runDuration),
  };
}

/** Groups consecutive rows of one test. */
function groupTests(rows: CsvRow[]): CsvRow[][] {
  const groups = new Map<string, CsvRow[]>();
  for (const row of rows) {
    if ((row.title ?? null) === null) continue;
    const key = row.testIndex ?? JSON.stringify([row.title, row.file]);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()];
}

function readFailures(rows: CsvRow[]) {
  const tests = rows.filter((row) => (row.title ?? null) !== null);
  const base = ({ title, file, line, project }: CsvRow) => ({
    title,
    file,
    line: number(line),
    project,
  });
  const flaky = tests
    .filter((row) => row.status === 'flaky')
    .map((row) => ({ ...base(row), retries: number(row.retries) }));
  return {
    exitCode: number(rows[0].exitCode),
    stats: readStats(rows[0]),
    failures: tests
      .filter((row) => row.status !== 'flaky')
      .map((row) => ({ ...base(row), status: row.status, error: row.error ?? null })),
    ...(flaky.length > 0 ? { flaky } : {}),
  };
}

function readFullReport(rows: CsvRow[]) {
  return {
    exitCode: number(rows[0].exitCode),
    stats: readStats(rows[0]),
    tests: groupTests(rows).map((group) => ({
      title: group[0].title,
      file: group[0].file,
      ok: boolean(group[0].ok),
      results: group
        .filter((row) => (row.status ?? null) !== null)
        .map((row) => ({
          project: row.project,
          status: row.status,
          duration: number(row.duration),
          errors: list(row, 'error'),
        })),
    })),
  };
}

function readFailedTests(rows: CsvRow[], detail: 'brief' | 'full') {
  const paginated = (rows[0].total ?? null) !== null;
  return {
    failedCount: number(rows[0].failedCount),
    ...(paginated
      ? {
          total: number(rows[0].total),
          offset: number(rows[0].offset),
          limit: number(rows[0].limit),
          nextOffset: number(rows[0].nextOffset),
        }
      : {}),
    tests: groupTests(rows).map((group) => ({
      title: group[0].title,
      file: group[0].file,
      failures: group.map((row) => ({
        ...((row.id ?? null) === null ? {} : { id: row.id }),
        project: row.project,
        status: row.status,
        ...(detail === 'full' ? { errors: list(row, 'error') } : { error: row.error ?? null }),
        attachments: list(row, 'attachment').map((name, i) => {
          const path = row[`attachmentPath${i + 1}`];
          return typeof path === 'string' ? { name, path } : { name };
        }),
      })),
    })),
  };
}

function readListSummary(rows: CsvRow[]) {
  return {
    count: number(rows[0].count),
    logicalTestCount: number(rows[0].logicalTestCount),
    fileCount: number(rows[0].fileCount),
    files: rows
      .filter((row) => (row.file ?? null) !== null)
      .map((row) => ({
        // The column is left out when no listed project has a name.
        project: row.project === undefined ? '' : row.project,
        file: row.file,
        tests: number(row.tests),
      })),
  };
}

function readListTests(rows: CsvRow[], detail: 'brief' | 'full') {
  const tests = rows.filter((row) => (row.title ?? null) !== null);
  const names = (row: CsvRow) => ({ suites: list(row, 'suite'), tags: list(row, 'tag') });
  if (detail === 'brief') {
    return {
      count: number(rows[0].count),
      tests: tests.map((row) => ({ title: row.title, file: row.file, ...names(row) })),
    };
  }
  return {
    count: number(rows[0].count),
    logicalTestCount: number(rows[0].logicalTestCount),
    fileCount: number(rows[0].fileCount),
    tests: tests.map((row) => ({
      project: row.project,
      file: row.file,
      line: number(row.line),
      column: number(row.column),
      ...((row.specFile ?? null) === null ? {} : { specFile: row.specFile }),
      title: row.title,
      ...names(row),
    })),
  };
}

function readRunStatus([row]: CsvRow[], detail: 'progress' | 'full') {
  const envKeys = list(row, 'envKey');
  return {
    runId: row.runId ?? null,
    state: row.state,
    elapsedMs: number(row.elapsedMs),
    progress: { current: number(row.current), total: number(row.total) },
    exitCode: number(row.exitCode),
    ...(detail === 'full' || (row.signal ?? null) !== null ? { signal: row.signal ?? null } : {}),
    error: row.error ?? null,
    stats: readStats(row),
    ...(detail === 'full'
      ? {
          tracking: boolean(row.tracking),
          pid: number(row.pid),
          startedAt: row.startedAt ?? null,
          completedAt: row.completedAt ?? null,
          timeoutMs: number(row.timeoutMs),
          command:
            (row.executable ?? null) === null
              ? null
              : { executable: row.executable, args: list(row, 'arg'), cwd: row.cwd },
          ...(envKeys.length > 0 ? { envKeys } : {}),
          resultsFile: {
            path: row.resultsPath,
            exists: boolean(row.resultsExists),
            mtimeMs: number(row.resultsMtimeMs),
            size: number(row.resultsSize),
            updatedAfterStart: boolean(row.resultsUpdatedAfterStart),
          },
        }
      : {}),
  };
}

describe('CSV responses carry the same data as JSON', () => {
  beforeEach(() => writeCustomReport(REPORT));

  afterEach(() => {
    spawnSyncMock.mockReset();
    writeDefaultReport();
  });

  describe('run_tests', () => {
    beforeEach(() => {
      spawnSyncMock.mockReturnValue(spawnSyncResult({ status: 1 }));
    });

    it('summary', async () => {
      const { csv, rows, json } = await both('run_tests', { detail: 'summary' });
      expect(csv).toBe('exitCode,expected,unexpected,flaky,skipped,runDuration\n1,2,6,1,1,4321.5');
      expect({ exitCode: number(rows[0].exitCode), stats: readStats(rows[0]) }).toEqual(json);
    });

    it('failures', async () => {
      const { header, rows, json } = await both('run_tests');
      expect(header).toEqual([
        ...['exitCode', 'expected', 'unexpected', 'flaky', 'skipped', 'runDuration'],
        ...['title', 'file', 'line', 'project', 'status', 'retries', 'error'],
      ]);
      expect(rows).toHaveLength(7);
      expect(readFailures(rows)).toEqual(json);
      expect(json.failures[0].error).toBe(TRICKY_ERROR);
      expectFirstRowOnly(rows, header.slice(0, 6));
    });

    it('full', async () => {
      const { header, rows, json } = await both('run_tests', { detail: 'full' });
      expect(rows).toHaveLength(9);
      expectFirstRowOnly(rows, header.slice(0, 6));
      expect(readFullReport(rows)).toEqual(json);
      expect(json.tests[1].results[0].errors).toEqual([TRICKY_ERROR, '', 'third']);
      expect(json.tests.at(-1)).toMatchObject({ title: 'has no project', results: [] });
    });

    it.each(['summary', 'failures', 'full'])('%s with an empty report', async (detail) => {
      writeCustomReport(HEALTHY);
      spawnSyncMock.mockReturnValue(spawnSyncResult());
      const { header, rows, json } = await both('run_tests', { detail });
      expect(header.slice(0, 2)).toEqual(['exitCode', 'expected']);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ exitCode: '0', expected: '0', unexpected: '0' });
      if (detail === 'failures') expect(readFailures(rows)).toEqual(json);
      if (detail === 'full') expect(readFullReport(rows)).toEqual(json);
    });
  });

  const VARYING_COLUMNS = {
    varyingExpected: 'expected',
    varyingReceived: 'received',
    varyingDiff: 'diff',
    varyingUrls: 'urls',
    varyingCallLog: 'callLog',
    varyingSpacing: 'spacing',
  };

  /** Rebuilds the JSON response, which leaves out varying parts and exception IDs without a value. */
  function readGroups(rows: CsvRow[]) {
    return {
      failedCount: number(rows[0].failedCount),
      groups: rows.map((row) => {
        const { failedCount: _, additionalErrorId, missingFirstErrorId, ...cells } = row;
        const varying = Object.entries(VARYING_COLUMNS).flatMap(([column, part]) =>
          cells[column] ? [[part, number(cells[column])]] : []
        );
        const group = Object.fromEntries(
          Object.entries(cells).filter(([column]) => !(column in VARYING_COLUMNS))
        );
        return {
          ...group,
          count: number(group.count),
          distinctErrors: number(group.distinctErrors),
          withAdditionalErrors: number(group.withAdditionalErrors),
          missingFirstError: number(group.missingFirstError),
          ...(varying.length > 0 ? { varying: Object.fromEntries(varying) } : {}),
          ...(additionalErrorId ? { additionalErrorId } : {}),
          ...(missingFirstErrorId ? { missingFirstErrorId } : {}),
        };
      }),
    };
  }

  describe('get_failed_tests', () => {
    it.each(['brief', 'full'] as const)('%s', async (detail) => {
      const { header, rows, json } = await both('get_failed_tests', { detail });
      expect(rows).toHaveLength(6);
      expectFirstRowOnly(rows, ['failedCount']);
      expect(readFailedTests(rows, detail)).toEqual(json);
      expect(json.tests[0].failures[0]).toMatchObject(
        detail === 'full' ? { errors: [TRICKY_ERROR, '', 'third'] } : { error: TRICKY_ERROR }
      );
      expect(header).toEqual([
        ...['failedCount', 'testIndex', 'title', 'file', 'project', 'status'],
        ...(detail === 'brief'
          ? ['error', 'attachment1', 'attachment2']
          : ['error1', 'error2', 'error3']),
        ...(detail === 'full'
          ? ['attachment1', 'attachmentPath1', 'attachment2', 'attachmentPath2']
          : []),
      ]);
    });

    it.each(['brief', 'full'] as const)('%s with IDs, and for one ID', async (detail) => {
      const listed = await both('get_failed_tests', { detail, includeIds: true });
      expect(listed.header.slice(0, 4)).toEqual(['failedCount', 'id', 'testIndex', 'title']);
      expect(readFailedTests(listed.rows, detail)).toEqual(listed.json);
      expect(new Set(listed.rows.map((row) => row.id)).size).toBe(6);

      for (const { id } of listed.rows) {
        const one = await both('get_failed_tests', { detail, failureId: id });
        expect(one.rows).toHaveLength(1);
        expect(one.rows[0]).toMatchObject({ failedCount: '3', id });
        expect(readFailedTests(one.rows, detail)).toEqual(one.json);
      }
    });

    it.each(['brief', 'full'] as const)('%s in pages', async (detail) => {
      const shared = ['failedCount', 'total', 'offset', 'limit', 'nextOffset'];
      const first = await both('get_failed_tests', { detail, offset: 0, limit: 2 });
      expect(first.header.slice(0, 6)).toEqual([...shared, 'title']);
      expectFirstRowOnly(first.rows, shared);
      expect(first.rows).toHaveLength(4);
      expect(first.json).toMatchObject({ total: 3, offset: 0, limit: 2, nextOffset: 2 });
      expect(readFailedTests(first.rows, detail)).toEqual(first.json);

      const last = await both('get_failed_tests', { detail, offset: 2, limit: 2 });
      expect(last.header.slice(0, 5)).toEqual([...shared.slice(0, 4), 'title']);
      expect(last.json).toMatchObject({ total: 3, offset: 2, limit: 2, nextOffset: null });
      expect(readFailedTests(last.rows, detail)).toEqual(last.json);

      const beyond = await both('get_failed_tests', { detail, offset: 3, limit: 2 });
      expect(beyond.csv).toBe('failedCount,total,offset,limit\n3,3,3,2');
      expect(readFailedTests(beyond.rows, detail)).toEqual(beyond.json);

      const rest = await both('get_failed_tests', { detail, offset: 1 });
      expect(rest.header.slice(0, 4)).toEqual(['failedCount', 'total', 'offset', 'testIndex']);
      expect(rest.json).toMatchObject({ limit: null, nextOffset: null });
      expect(readFailedTests(rest.rows, detail)).toEqual(rest.json);
    });

    it('groups', async () => {
      const { header, rows, json } = await both('get_failed_tests', { detail: 'groups' });
      expect(header).toEqual([
        ...['failedCount', 'groupId', 'count', 'project', 'status'],
        ...['error', 'distinctErrors', 'exampleId', 'withAdditionalErrors', 'additionalErrorId'],
        ...['missingFirstError', 'missingFirstErrorId'],
      ]);
      expectFirstRowOnly(rows, ['failedCount']);
      expect(readGroups(rows)).toEqual(json);
      expect(json.groups[0]).toMatchObject({
        project: 'Chromium',
        error: TRICKY_ERROR,
        withAdditionalErrors: 1,
        additionalErrorId: json.groups[0].exampleId,
      });
      // The other groups leave the cell empty, and JSON leaves the field out.
      expect(rows.slice(1).map((row) => row.additionalErrorId)).toEqual(
        rows.slice(1).map(() => null)
      );
      expect(json.groups[1]).not.toHaveProperty('additionalErrorId');
    });

    it('groups without exceptions have no exception ID columns', async () => {
      const test = (projectName: string) => ({
        projectName,
        status: 'unexpected',
        results: [attempt('failed', ['only'])],
      });
      const specs = [spec('fails', 1, [test('Chromium'), test('Firefox')])];
      writeCustomReport({ ...REPORT, suites: [{ ...REPORT.suites[0], specs }] });
      const { header, rows, json } = await both('get_failed_tests', { detail: 'groups' });
      expect(header.slice(-3)).toEqual(['exampleId', 'withAdditionalErrors', 'missingFirstError']);
      expect(rows).toHaveLength(2);
      expect(readGroups(rows)).toEqual(json);
    });

    it('groups that vary in different parts', async () => {
      const toBe = (message: string, values: string) =>
        `Error: ${message}\n\nexpect(received).toBe(expected)\n\n${values}`;
      const click = (log: string) => `Error: click\nCall log:\n  - waiting\n${log}`;
      const pairs = [
        [toBe('A', 'Expected: 1\nReceived: 0'), toBe('A', 'Expected: 2\nReceived: 0')],
        [toBe('B', 'Expected: 1\nReceived: 0'), toBe('B', 'Expected: 1\nReceived: 2')],
        [toBe('C', '- Expected  - 1\n\n- a'), toBe('C', '- Expected  - 1\n\n- b')],
        ['Error: http://a.test/x', 'Error: http://a.test/y'],
        [click('  - one'), click('  - two')],
        ['Error: a b', 'Error: a  b'],
        ['Error: same', 'Error: same'],
      ];
      const writePairs = (selected: string[][]) =>
        writeCustomReport({
          ...REPORT,
          suites: [
            {
              ...REPORT.suites[0],
              specs: selected.flat().map((error, i) =>
                spec(`test ${i}`, i + 1, [
                  {
                    projectName: 'Chromium',
                    status: 'unexpected',
                    results: [attempt('failed', [error])],
                  },
                ])
              ),
            },
          ],
        });

      writePairs(pairs);
      const all = await both('get_failed_tests', { detail: 'groups' });
      const columns = Object.keys(VARYING_COLUMNS);
      const start = all.header.indexOf('distinctErrors') + 1;
      expect(all.header.slice(start, start + 7)).toEqual([...columns, 'exampleId']);
      // Each group fills only its own column, and the last one fills none.
      expect(all.rows.map((row) => columns.map((column) => row[column]))).toEqual(
        pairs.map((_, group) => columns.map((_, column) => (column === group ? '2' : null)))
      );
      expect(readGroups(all.rows)).toEqual(all.json);

      writePairs(pairs.slice(-2));
      const some = await both('get_failed_tests', { detail: 'groups' });
      expect(some.header.filter((name) => name.startsWith('varying'))).toEqual(['varyingSpacing']);
      expect(readGroups(some.rows)).toEqual(some.json);
    });

    it('groups without failures', async () => {
      writeCustomReport(HEALTHY);
      const { header, rows, json } = await both('get_failed_tests', { detail: 'groups' });
      expect(header).toEqual(['failedCount']);
      expect(rows).toEqual([{ failedCount: '0' }]);
      expect(json).toEqual({ failedCount: 0, groups: [] });
    });

    it('omits testIndex when title and file identify every test', async () => {
      const suite = REPORT.suites[0];
      writeCustomReport({ ...REPORT, suites: [{ ...suite, specs: suite.specs.slice(1, 3) }] });
      const { header, rows, json } = await both('get_failed_tests');
      expect(header).not.toContain('testIndex');
      expect(readFailedTests(rows, 'brief')).toEqual(json);
    });

    it('reports an oversized CSV as an error and still returns JSON', async () => {
      const specs = Array.from({ length: 1001 }, (_, i) =>
        spec(`test ${i}`, i, [
          {
            projectName: 'Chromium',
            status: 'unexpected',
            results: [attempt('failed', Array(i === 0 ? 1000 : 1).fill('e'))],
          },
        ])
      );
      writeCustomReport({ ...REPORT, suites: [{ ...REPORT.suites[0], specs }] });

      const csv = await client.callTool({
        name: 'get_failed_tests',
        arguments: { detail: 'full' },
      });
      expect(csv.isError).toBe(true);
      expect((csv.content as TextContent[])[0].text).toBe(
        'ERROR: The CSV response is too large (more than 1000000 cells). Pass format "json" instead.'
      );

      const json = JSON.parse(await call('get_failed_tests', { detail: 'full', format: 'json' }));
      expect(json.failedCount).toBe(1001);
      expect(json.tests[0].failures[0].errors).toHaveLength(1000);
      // Brief detail has one error per test, so it still fits.
      expect(readCsv(await call('get_failed_tests', {})).rows).toHaveLength(1001);
    });

    it.each(['brief', 'full'] as const)('%s without failures', async (detail) => {
      writeCustomReport(HEALTHY);
      const { header, rows, json } = await both('get_failed_tests', { detail });
      expect(header).toEqual(['failedCount']);
      expect(rows).toHaveLength(1);
      expect(rows).toEqual([{ failedCount: '0' }]);
      expect(readFailedTests(rows, detail)).toEqual(json);
    });
  });

  it.each([TRICKY, '', 'plain'])('get_test_attachment with content %j', async (content) => {
    writeFileSync(attachmentPath, content);
    const { header, rows, json } = await both(
      'get_test_attachment',
      {
        testTitle: TRICKY,
        attachmentName: 'notes',
      },
      true
    );
    writeFileSync(attachmentPath, TRICKY);
    expect(header).toEqual(['testTitle', 'project', 'file', 'attachmentName', 'content']);
    expect(rows).toEqual([json]);
    expect(rows[0].content).toBe(content);
  });

  describe('list_tests', () => {
    const listed = (title: string, line: number, projects: string[], tags: string[]) => ({
      ...spec(
        title,
        line,
        projects.map((projectName) => ({ projectName }))
      ),
      tags,
    });
    const stdout = JSON.stringify({
      config: {},
      errors: [],
      stats: {},
      suites: [
        {
          title: 'a, b.spec.ts',
          file: 'tests/a, b.spec.ts',
          specs: [listed('top level', 1, ['Chromium', ''], [])],
          suites: [
            {
              title: TRICKY,
              file: 'tests/helper.ts',
              specs: [listed(TRICKY, 2, ['Chromium'], ['smoke', '@a,b'])],
              suites: [{ title: '', file: 'x.ts', specs: [listed('deep', 3, ['Firefox'], [])] }],
            },
          ],
        },
        // The same helper-declared test loaded by another spec file sets specFile.
        {
          title: 'other.spec.ts',
          file: 'other.spec.ts',
          specs: [listed('from helper', 4, ['Chromium'], ['@x'])],
        },
      ],
    });

    it.each(['brief', 'full'] as const)('%s', async (detail) => {
      spawnSyncMock.mockReturnValue(spawnSyncResult({ stdout }));
      const { rows, json } = await both('list_tests', { detail });
      expect(rows).toHaveLength(detail === 'brief' ? 4 : 5);
      expectFirstRowOnly(
        rows,
        detail === 'brief' ? ['count'] : ['count', 'logicalTestCount', 'fileCount']
      );
      expect(readListTests(rows, detail)).toEqual(json);
      if (detail === 'full') {
        expect(rows.map((row) => row.specFile)).toContain('other.spec.ts');
        expect(rows[1].project).toBe('');
      }
    });

    it.each(['brief', 'full'] as const)('%s without tests', async (detail) => {
      spawnSyncMock.mockReturnValue(
        spawnSyncResult({ stdout: JSON.stringify({ config: {}, stats: {}, suites: [] }) })
      );
      const { csv, rows, json } = await both('list_tests', { detail });
      expect(csv).toBe(detail === 'brief' ? 'count\n0' : 'count,logicalTestCount,fileCount\n0,0,0');
      expect(readListTests(rows, detail)).toEqual(json);
    });

    it('summary', async () => {
      spawnSyncMock.mockReturnValue(spawnSyncResult({ stdout }));
      const { header, rows, json } = await both('list_tests', { detail: 'summary' });
      const totals = ['count', 'logicalTestCount', 'fileCount'];
      expect(header).toEqual([...totals, 'project', 'file', 'tests']);
      expectFirstRowOnly(rows, totals);
      expect(readListSummary(rows)).toEqual(json);
      // An unnamed project next to named ones stays visible as an empty string.
      expect(json.files).toEqual([
        { project: 'Chromium', file: 'tests/a, b.spec.ts', tests: 2 },
        { project: 'Chromium', file: 'other.spec.ts', tests: 1 },
        { project: '', file: 'tests/a, b.spec.ts', tests: 1 },
        { project: 'Firefox', file: 'tests/a, b.spec.ts', tests: 1 },
      ]);
    });

    it.each([
      ['without projects', [listed('t', 1, [''], [])], 'file,tests\n1,1,1,"tests/a, b.spec.ts",1'],
      ['without tests', [], '\n0,0,0'],
    ])('summary %s', async (_, specs, end) => {
      const file = 'tests/a, b.spec.ts';
      const report = { config: {}, stats: {}, suites: [{ title: file, file, specs }] };
      spawnSyncMock.mockReturnValue(spawnSyncResult({ stdout: JSON.stringify(report) }));
      const { csv, rows, json } = await both('list_tests', { detail: 'summary' });
      const separator = specs.length > 0 ? ',' : '';
      expect(csv).toBe(`count,logicalTestCount,fileCount${separator}${end}`);
      expect(readListSummary(rows)).toEqual(json);
    });
  });
});

describe('CSV run status carries the same data as JSON', () => {
  beforeEach(() => {
    resetSpawnState();
    deleteReport();
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    cleanupSpawnState();
  });

  it.each(['progress', 'full'] as const)(
    'background launch and polling with detail %s',
    async (detail) => {
      const run = mockNextSpawn(createSpawnControl(2468));
      const launch = await call('run_tests', { wait: false, tag: '@a, "b"', detail });
      const runId = readCsv(launch).rows[0].runId!;

      const running = await both('get_run_status', { runId, detail });
      expect(running.csv).toBe(launch);
      if (detail === 'progress') expect(running.header).toEqual(['runId', 'state', 'elapsedMs']);
      expect(readRunStatus(running.rows, detail)).toEqual(running.json);
      expect(running.json).toMatchObject({ state: 'running', stats: null });

      run.child.stderr.write(`${runId}[0/2]\n`);
      const progress = await both('get_run_status', { runId, detail });
      expect(progress.rows[0]).toMatchObject({ current: '0', total: '2' });
      expect(readRunStatus(progress.rows, detail)).toEqual(progress.json);

      writeDefaultReport();
      markReportUpdatedAfter(new Date(1_800_000_000_000).toISOString());
      run.finish({ code: 1 });
      await waitForRunEvents();
      const finished = await both('get_run_status', { runId, detail });
      expect(readRunStatus(finished.rows, detail)).toEqual(finished.json);
      expect(finished.json).toMatchObject({ state: 'failed', exitCode: 1, stats });
      if (detail === 'full') {
        expect(finished.rows[0]).toMatchObject({ executable: process.execPath, arg4: '@a, "b"' });
      }
    }
  );

  it.each(['progress', 'full'] as const)(
    'signal and spawn error with detail %s',
    async (detail) => {
      const run = mockNextSpawn(createSpawnControl());
      const { runId } = readCsv(await call('run_tests', { wait: false, detail })).rows[0];
      run.finish({ code: null, signal: 'SIGKILL' });
      await waitForRunEvents();
      const killed = await both('get_run_status', { runId, detail });
      expect(killed.rows[0].signal).toBe('SIGKILL');
      expect(readRunStatus(killed.rows, detail)).toEqual(killed.json);

      spawnMock.mockImplementationOnce(() => {
        throw new Error(TRICKY);
      });
      const failed = readCsv(await call('run_tests', { wait: false, detail })).rows[0];
      expect(failed.error).toBe(`Failed to spawn Playwright: ${TRICKY}`);
    }
  );

  it.each(['progress', 'full'] as const)('idle state with detail %s', async (detail) => {
    const args = { workingDirectory: 'test/fixtures/test-results', detail };
    const idle = await both('get_run_status', args);
    expect(idle.rows[0]).toMatchObject({ state: 'idle', elapsedMs: '0' });
    expect(idle.header).not.toContain('runId');
    expect(readRunStatus(idle.rows, detail)).toEqual(idle.json);
  });
});
