import {
  client,
  deleteReport,
  FINAL_ERROR_CASES,
  parseFailedTestsResult,
  setupMcpClient,
  suites,
  writeCustomReport,
  writeDefaultReport,
  writeReportWithFinalError,
} from './helpers/mcp.js';
import type { TextContent } from './helpers/mcp.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

setupMcpClient();

describe('get_failed_tests', () => {
  let data: ReturnType<typeof parseFailedTestsResult>;

  beforeAll(async () => {
    data = parseFailedTestsResult(
      await client.callTool({ name: 'get_failed_tests', arguments: {} })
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
      await client.callTool({ name: 'get_failed_tests', arguments: { detail: 'brief' } })
    );
    expect(brief).toEqual(data);
  });

  it('returns the original attachment path in full mode', async () => {
    const full = parseFailedTestsResult(
      await client.callTool({ name: 'get_failed_tests', arguments: { detail: 'full' } })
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

describe.each(['brief', 'full'])('get_failed_tests — %s detail', (detail) => {
  afterEach(() => writeDefaultReport());

  async function getFailures() {
    return parseFailedTestsResult(
      await client.callTool({ name: 'get_failed_tests', arguments: { detail } })
    );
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
    expect(data.tests[0].failures[0].error).toBe(
      detail === 'full' ? formatted : 'Expected: 42\nReceived: 0\n    at tests/x.spec.ts:3:9'
    );
  });

  it.each(FINAL_ERROR_CASES)('reports the final error for $name', async ({ error, expected }) => {
    writeReportWithFinalError(error);
    const data = await getFailures();
    expect(data.failedCount).toBe(1);
    expect(data.tests[0].failures[0].attachments).toEqual([]);
    expect(data.tests[0].failures[0].error).toBe(expected);
  });

  it('returns null error when the failing result has no error object', async () => {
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
    expect(data.tests[0].failures[0].error).toBeNull();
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
      { project: 'Chromium', status: 'unknown', error: null, attachments: [] },
    ]);
  });
});
