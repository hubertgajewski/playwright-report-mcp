import {
  client,
  deleteReport,
  FINAL_ERROR_CASES,
  MULTI_ERROR_CASES,
  parseFailedTestsResult,
  parseFullFailedTestsResult,
  setupMcpClient,
  suites,
  writeCustomReport,
  writeDefaultReport,
  writeReportWithFinalError,
  writeReportWithFinalErrors,
  writeReportWithRetriedErrors,
} from './helpers/mcp.js';
import { readCsv } from './helpers/csv.js';
import type { FailedTestsResult, FullFailedTestsResult, TextContent } from './helpers/mcp.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

setupMcpClient();

describe('get_failed_tests', () => {
  let data: ReturnType<typeof parseFailedTestsResult>;

  beforeAll(async () => {
    data = parseFailedTestsResult(
      await client.callTool({ name: 'get_failed_tests', arguments: { format: 'json' } })
    );
  });

  it('returns only failed tests', () => {
    expect(data.failedCount).toBe(1);
    expect(data.tests[0].title).toBe('login fails with wrong password');
  });

  it('includes error message', () => {
    expect(data.tests[0].failures[0].error).toContain('Login failed');
  });

  it('returns attachment names without paths by default and in explicit brief mode', async () => {
    expect(data.tests[0].file).toBe('tests/auth.spec.ts');
    expect(data.tests[0].failures[0]).toMatchObject({ project: 'Chromium', status: 'failed' });
    expect(data.tests[0].failures[0].attachments).toEqual([{ name: 'diagnosis' }]);
    const brief = parseFailedTestsResult(
      await client.callTool({
        name: 'get_failed_tests',
        arguments: { detail: 'brief', format: 'json' },
      })
    );
    expect(brief).toEqual(data);
  });

  it('returns the original attachment path in full mode', async () => {
    const full = parseFullFailedTestsResult(
      await client.callTool({
        name: 'get_failed_tests',
        arguments: { detail: 'full', format: 'json' },
      })
    );
    const { name, path } = suites[0].specs[1].tests[0].results[0].attachments[0];
    expect(full.tests[0].failures[0].attachments).toEqual([{ name, path }]);
  });

  it('rejects unsupported detail levels', async () => {
    const result = await client.callTool({
      name: 'get_failed_tests',
      arguments: { detail: 'summary' },
    });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('detail');
  });
});

describe('get_failed_tests — missing report', () => {
  beforeEach(() => deleteReport());
  afterEach(() => writeDefaultReport());

  it('returns error when results.json is missing', async () => {
    const result = await client.callTool({ name: 'get_failed_tests', arguments: {} });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('No results.json');
  });
});

describe('get_failed_tests — invalid report', () => {
  afterEach(() => writeDefaultReport());

  it('returns a distinct error when results.json exists but is malformed', async () => {
    writeCustomReport({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'missing ok flag',
              file: 'tests/x.spec.ts',
              line: 1,
              tests: [{ projectName: 'Chromium', status: 'expected', results: [] }],
            },
          ],
        },
      ],
      stats: { expected: 1, unexpected: 0, skipped: 0, duration: 0 },
    });

    const result = await client.callTool({ name: 'get_failed_tests', arguments: {} });

    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('Invalid results.json');
    expect(text).not.toContain('No results.json');
  });
});

describe.each(['brief', 'full'] as const)('get_failed_tests — %s detail', (detail) => {
  afterEach(() => writeDefaultReport());

  async function getFailures(): Promise<FailedTestsResult | FullFailedTestsResult> {
    const result = await client.callTool({
      name: 'get_failed_tests',
      arguments: { detail, format: 'json' },
    });
    return detail === 'brief' ? parseFailedTestsResult(result) : parseFullFailedTestsResult(result);
  }

  /** The error representation for `detail`: brief keeps one string, full lists every error. */
  function expectedError(error: string | null) {
    return detail === 'brief' ? { error } : { errors: error === null ? [] : [error] };
  }

  it('returns an empty list for an empty report', async () => {
    writeCustomReport({
      suites: [],
      stats: { expected: 0, unexpected: 0, skipped: 0, duration: 0 },
    });
    expect(await getFailures()).toEqual({ failedCount: 0, tests: [] });
  });

  it.each(['message', 'value'])('strips only ANSI codes from error.%s', async (field) => {
    const formatted =
      'Expected: \x1b[32m42\x1b[39m\nReceived: \x1b[31m0\x1b[0m\n    at tests/x.spec.ts:3:9';
    writeReportWithFinalError({ [field]: formatted });
    const data = await getFailures();
    expect(data.tests[0].failures[0]).toMatchObject(
      expectedError('Expected: 42\nReceived: 0\n    at tests/x.spec.ts:3:9')
    );
  });

  it.each(FINAL_ERROR_CASES)('reports the final error for $name', async ({ error, expected }) => {
    writeReportWithFinalError(error);
    const data = await getFailures();
    expect(data.failedCount).toBe(1);
    expect(data.tests[0].failures[0].attachments).toEqual([]);
    expect(data.tests[0].failures[0]).toMatchObject(expectedError(expected));
  });

  it('reports no error when the failing result has no error object', async () => {
    writeCustomReport({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'errorless failure',
              file: 'tests/x.spec.ts',
              line: 1,
              ok: false,
              tests: [
                {
                  projectName: 'Chromium',
                  status: 'unexpected',
                  results: [{ status: 'failed', duration: 10 }],
                },
              ],
            },
          ],
        },
      ],
      stats: { expected: 0, unexpected: 1, skipped: 0, duration: 10 },
    });
    const data = await getFailures();
    expect(data.tests[0].failures[0].attachments).toEqual([]);
    expect(data.tests[0].failures[0]).toMatchObject(expectedError(null));
  });

  it('reports an unexpected project with unknown attempt status when there are no attempts', async () => {
    writeCustomReport({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'empty results',
              file: 'tests/x.spec.ts',
              line: 1,
              ok: false,
              tests: [{ projectName: 'Chromium', status: 'unexpected', results: [] }],
            },
          ],
        },
      ],
      stats: { expected: 0, unexpected: 1, skipped: 0, duration: 0 },
    });
    const data = await getFailures();
    expect(data.failedCount).toBe(1);
    expect(data.tests[0].failures).toEqual([
      { project: 'Chromium', status: 'unknown', ...expectedError(null), attachments: [] },
    ]);
  });

  it.each(MULTI_ERROR_CASES)(
    'reports the error representation for $name',
    async ({ error, errors, plainError, plainErrors }) => {
      writeReportWithFinalErrors(error, errors);
      const failure = (await getFailures()).tests[0].failures[0];
      expect(failure).toMatchObject(
        detail === 'full' ? { errors: plainErrors } : { error: plainError }
      );
    }
  );

  it('falls back to the singular error once when errors is empty', async () => {
    writeReportWithFinalErrors('only error', []);
    const failure = (await getFailures()).tests[0].failures[0];
    expect(failure).toMatchObject(expectedError('only error'));
  });

  it('returns only errors from the final attempt', async () => {
    writeReportWithRetriedErrors();
    const failure = (await getFailures()).tests[0].failures[0];
    expect(failure).toMatchObject({
      status: 'timedOut',
      ...(detail === 'full' ? { errors: ['final A', 'final B'] } : { error: 'final A' }),
    });
  });
});

describe('get_failed_tests — failure IDs', () => {
  const attachments = [
    { name: 'error-context', contentType: 'text/markdown', path: '/results/error-context.md' },
    { name: 'inline', contentType: 'text/plain' },
  ];
  const unexpected = (projectName: string, message: string) => ({
    projectName,
    status: 'unexpected',
    results: [
      { status: 'failed', duration: 1, error: { message: 'earlier attempt' }, attachments: [] },
      {
        status: 'timedOut',
        duration: 1,
        error: { message },
        errors: [{ message }, { message: `${message}, then more` }],
        attachments,
      },
    ],
  });
  const passing = {
    projectName: 'webkit',
    status: 'expected',
    results: [{ status: 'passed', duration: 1, attachments: [] }],
  };
  const spec = (file: string, line: number, tests: unknown[]) => ({
    title: 'same title',
    file,
    line,
    ok: false,
    tests,
  });
  const suite = (file: string, specs: unknown[]) => ({ title: file, file, specs });

  // The title repeats across files, projects, describe blocks and, as with
  // --repeat-each, within one project of one spec.
  const REPORT = {
    suites: [
      suite('a.spec.ts', [
        spec('a.spec.ts', 1, [
          passing,
          unexpected('chromium', 'one'),
          unexpected('firefox', 'two'),
        ]),
        spec('a.spec.ts', 9, [unexpected('chromium', 'three')]),
      ]),
      suite('b.spec.ts', [
        spec('b.spec.ts', 1, [unexpected('chromium', 'four'), unexpected('chromium', 'five')]),
      ]),
    ],
    stats: { expected: 1, unexpected: 5, skipped: 0, duration: 10 },
  };

  type Listed = {
    failedCount: number;
    tests: Array<{ title: string; file: string; failures: Array<{ id: string; project: string }> }>;
  };

  async function query(args: Record<string, unknown>) {
    const result = await client.callTool({ name: 'get_failed_tests', arguments: args });
    return { isError: result.isError ?? false, text: (result.content as TextContent[])[0].text };
  }

  async function getJson(args: Record<string, unknown>): Promise<Listed> {
    const { isError, text } = await query({ ...args, format: 'json' });
    expect(isError).toBe(false);
    return JSON.parse(text);
  }

  const idsIn = ({ tests }: Listed) =>
    tests.flatMap(({ failures }) => failures.map(({ id }) => id));

  beforeEach(() => writeCustomReport(REPORT));
  afterEach(() => writeDefaultReport());

  it('lists unique IDs that stay the same across queries, details and formats', async () => {
    const ids = idsIn(await getJson({ includeIds: true }));
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
    expect(idsIn(await getJson({ includeIds: true }))).toEqual(ids);
    expect(idsIn(await getJson({ includeIds: true, detail: 'full' }))).toEqual(ids);
    for (const detail of ['brief', 'full']) {
      const { rows } = readCsv((await query({ includeIds: true, detail })).text);
      expect(rows.map(({ id }) => id)).toEqual(ids);
    }
  });

  it('changes nothing else in the listing', async () => {
    for (const detail of ['brief', 'full']) {
      const withIds = await getJson({ detail, includeIds: true });
      for (const { failures } of withIds.tests) {
        for (const failure of failures) delete (failure as { id?: string }).id;
      }
      const without = await getJson({ detail });
      expect(withIds).toEqual(without);
      expect(await getJson({ detail, includeIds: false })).toEqual(without);
    }
  });

  it('returns every final-attempt error and attachment of the selected failure only', async () => {
    const ids = idsIn(await getJson({ includeIds: true }));
    const expected = [
      ['a.spec.ts', 'chromium', 'one'],
      ['a.spec.ts', 'firefox', 'two'],
      ['a.spec.ts', 'chromium', 'three'],
      ['b.spec.ts', 'chromium', 'four'],
      ['b.spec.ts', 'chromium', 'five'],
    ];
    for (const [i, [file, project, message]] of expected.entries()) {
      expect(await getJson({ detail: 'full', failureId: ids[i] })).toEqual({
        failedCount: 3,
        tests: [
          {
            title: 'same title',
            file,
            failures: [
              {
                id: ids[i],
                project,
                status: 'timedOut',
                errors: [message, `${message}, then more`],
                attachments: [
                  { name: 'error-context', path: '/results/error-context.md' },
                  { name: 'inline' },
                ],
              },
            ],
          },
        ],
      });
    }
  });

  it('honors brief detail for a selected failure', async () => {
    const [, id] = idsIn(await getJson({ includeIds: true }));
    const { tests } = await getJson({ failureId: id });
    expect(tests).toHaveLength(1);
    expect(tests[0].failures).toEqual([
      {
        id,
        project: 'firefox',
        status: 'timedOut',
        error: 'two',
        attachments: [{ name: 'error-context' }, { name: 'inline' }],
      },
    ]);
  });

  it.each(['csv', 'json'])('rejects unknown IDs in %s', async (format) => {
    const [first] = idsIn(await getJson({ includeIds: true }));
    const unknown = ['', 'F1', 'same title', first.toLowerCase(), first.replace('F1-', 'F6-')];
    for (const failureId of unknown) {
      expect(await query({ detail: 'full', failureId, format })).toEqual({
        isError: true,
        text: `ERROR: Unknown failureId: "${failureId}". Call get_failed_tests with includeIds true to list the current IDs.`,
      });
    }
  });

  it.each(['csv', 'json'])('rejects IDs from a replaced report in %s', async (format) => {
    const [first] = idsIn(await getJson({ includeIds: true }));
    // The same tests fail again; only the run's duration differs.
    writeCustomReport({ ...REPORT, stats: { ...REPORT.stats, duration: 11 } });
    expect(await query({ detail: 'full', failureId: first, format })).toEqual({
      isError: true,
      text: `ERROR: failureId "${first}" belongs to a different report; results.json has changed since it was listed. Call get_failed_tests with includeIds true to list the current IDs.`,
    });

    writeCustomReport(REPORT);
    expect(idsIn(await getJson({ failureId: first }))).toEqual([first]);
  });

  it('rejects any ID when the report has no failures', async () => {
    writeCustomReport({ ...REPORT, suites: [] });
    expect(await getJson({ includeIds: true })).toEqual({ failedCount: 0, tests: [] });
    expect((await query({ failureId: 'F1' })).isError).toBe(true);
  });
});
