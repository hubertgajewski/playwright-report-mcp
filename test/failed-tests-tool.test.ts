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
import type { FailedTestsResult, FullFailedTestsResult, TextContent } from './helpers/mcp.js';
import { stripVTControlCharacters } from 'node:util';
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

  it.each(['message', 'value'])('preserves diagnostic text in error.%s', async (field) => {
    const formatted =
      'Expected: \x1b[32m42\x1b[39m\nReceived: \x1b[31m0\x1b[0m\n    at tests/x.spec.ts:3:9';
    writeReportWithFinalError({ [field]: formatted });
    const data = await getFailures();
    expect(data.tests[0].failures[0]).toMatchObject(
      expectedError(
        detail === 'full' ? formatted : 'Expected: 42\nReceived: 0\n    at tests/x.spec.ts:3:9'
      )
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
    async ({ error, errors }) => {
      writeReportWithFinalErrors(error, errors);
      const failure = (await getFailures()).tests[0].failures[0];
      expect(failure).toMatchObject(
        detail === 'full' ? { errors } : { error: stripVTControlCharacters(error) }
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
