import { writeFileSync } from 'fs';
import { join } from 'path';
import {
  cleanupSpawnState,
  client,
  createSpawnControl,
  mockNextSpawn,
  parseProgressRunStatusResult,
  parseTrackedRunStatusResult,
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
} from './helpers/mcp.js';
import { readCsv } from './helpers/csv.js';
import type { TextContent } from './helpers/mcp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

setupMcpClient();

// Leading, repeated, trailing, and tab whitespace that compact serialization must keep.
const SPACED_TEXT = '  indented\n\tline  with   gaps  \n';
const SPACED_TITLE = 'keeps  spaced  title';

const LIST_STDOUT = JSON.stringify({
  suites: [
    {
      title: 'nav.spec.ts',
      file: 'tests/nav.spec.ts',
      specs: [
        {
          title: SPACED_TITLE,
          file: 'tests/nav.spec.ts',
          line: 3,
          tags: ['smoke'],
          tests: [{ projectName: 'Chromium', results: [] }],
        },
      ],
    },
  ],
});

function writeSpacedReport() {
  const attachmentPath = join(resultsDir, 'spaced.txt');
  writeFileSync(attachmentPath, SPACED_TEXT);
  writeCustomReport({
    stats,
    suites: [
      {
        title: 'spaced',
        file: 'spaced.spec.ts',
        specs: [
          {
            title: SPACED_TITLE,
            ok: false,
            file: 'spaced.spec.ts',
            line: 1,
            tests: [
              {
                projectName: 'Chromium',
                status: 'unexpected',
                results: [
                  {
                    status: 'failed',
                    duration: 10,
                    error: { message: SPACED_TEXT },
                    attachments: [
                      { name: 'spaced', contentType: 'text/plain', path: attachmentPath },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        suites: [],
      },
    ],
  });
}

async function callText(name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBeFalsy();
  return (result.content as TextContent[])[0].text;
}

const TOOL_CASES: Array<[string, Record<string, unknown>, () => void]> = [
  ['run_tests', {}, () => {}],
  ['get_run_status', {}, () => {}],
  ['get_failed_tests', {}, () => {}],
  ['get_test_attachment', { testTitle: SPACED_TITLE, attachmentName: 'spaced' }, () => {}],
  ['list_tests', {}, () => spawnSyncMock.mockReturnValue(spawnSyncResult({ stdout: LIST_STDOUT }))],
];

describe('response formatting — every tool', () => {
  beforeEach(() => {
    writeSpacedReport();
  });

  afterEach(() => {
    spawnSyncMock.mockReset();
    writeDefaultReport();
  });

  it.each(TOOL_CASES)(
    '%s returns the same CSV by default, on request, and with any pretty value',
    async (name, args, arrange) => {
      arrange();
      const omitted = await callText(name, args);

      const { header, rows } = readCsv(omitted, name === 'get_test_attachment');
      expect(header.length).toBeGreaterThan(1);
      expect(rows.length).toBeGreaterThan(0);
      for (const options of [
        { format: 'csv' },
        { pretty: true },
        { pretty: false },
        { format: 'csv', pretty: true },
      ]) {
        expect(await callText(name, { ...args, ...options })).toBe(omitted);
      }
    }
  );

  it.each(TOOL_CASES)(
    '%s returns compact JSON for format json and two-space JSON with pretty true',
    async (name, args, arrange) => {
      arrange();
      const json = { ...args, format: 'json' };
      const omitted = await callText(name, json);
      const compact = await callText(name, { ...json, pretty: false });
      const pretty = await callText(name, { ...json, pretty: true });

      const parsed: unknown = JSON.parse(omitted);
      expect(omitted).toBe(JSON.stringify(parsed));
      expect(omitted).not.toContain('\n');
      expect(compact).toBe(omitted);
      expect(pretty).toBe(JSON.stringify(parsed, null, 2));
      expect(JSON.parse(pretty)).toEqual(parsed);
    }
  );

  it('preserves whitespace inside string values in compact and pretty JSON', async () => {
    for (const pretty of [false, true]) {
      const failed = JSON.parse(await callText('get_failed_tests', { format: 'json', pretty }));
      expect(failed.tests[0].title).toBe(SPACED_TITLE);
      expect(failed.tests[0].failures[0].error).toBe(SPACED_TEXT);

      const attachment = JSON.parse(
        await callText('get_test_attachment', {
          testTitle: SPACED_TITLE,
          attachmentName: 'spaced',
          format: 'json',
          pretty,
        })
      );
      expect(attachment.content).toBe(SPACED_TEXT);
    }
  });

  it.each(TOOL_CASES)(
    '%s rejects invalid format and pretty values before running anything',
    async (name, args) => {
      resetSpawnState();
      spawnSyncMock.mockClear();
      const invalid = [
        ...['xml', 'CSV', '', 1, true, null, ['csv']].map((format) => ({ format })),
        ...['yes', 1, null].flatMap((pretty) => [{ pretty }, { pretty, format: 'json' }]),
      ];
      for (const options of invalid) {
        const result = await client.callTool({ name, arguments: { ...args, ...options } });
        expect(result.isError).toBe(true);
        expect((result.content as TextContent[])[0].text).toContain(Object.keys(options)[0]);
      }
      expect(spawnSyncMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    }
  );

  it('keeps existing error responses unchanged for every format and pretty value', async () => {
    for (const options of [
      {},
      ...['csv', 'json'].flatMap((format) => [
        { format, pretty: false },
        { format, pretty: true },
      ]),
    ]) {
      const unknownRun = await client.callTool({
        name: 'get_run_status',
        arguments: { runId: 'run-missing', ...options },
      });
      expect(unknownRun.isError).toBe(true);
      expect((unknownRun.content as TextContent[])[0].text).toBe(
        'ERROR: Unknown runId: run-missing'
      );

      const missingTest = await client.callTool({
        name: 'get_test_attachment',
        arguments: { testTitle: 'nope', attachmentName: 'spaced', ...options },
      });
      expect(missingTest.isError).toBe(true);
      expect((missingTest.content as TextContent[])[0].text).toBe(
        'ERROR: Test not found in last report: "nope"'
      );

      spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ error: new Error('ENOENT') }));
      const failedRun = await client.callTool({ name: 'run_tests', arguments: options });
      expect(failedRun.isError).toBe(true);
      expect((failedRun.content as TextContent[])[0].text).toBe(
        'ERROR: Failed to spawn Playwright: ENOENT'
      );

      spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ stdout: 'not json', stderr: 'why' }));
      const failedList = await client.callTool({ name: 'list_tests', arguments: options });
      expect(failedList.isError).toBe(true);
      expect((failedList.content as TextContent[])[0].text).toBe(
        'ERROR: Failed to parse Playwright --list JSON output: Playwright --list output contained no JSON test report.\nstderr: why'
      );
    }
  });
});

describe('response formatting — background run_tests', () => {
  beforeEach(() => {
    resetSpawnState();
  });

  afterEach(() => {
    cleanupSpawnState();
  });

  async function launch(args: Record<string, unknown>) {
    const run = mockNextSpawn(createSpawnControl());
    const result = await client.callTool({
      name: 'run_tests',
      arguments: { wait: false, format: 'json', ...args },
    });
    const text = (result.content as TextContent[])[0].text;
    const data =
      args.detail === 'full'
        ? parseTrackedRunStatusResult(result)
        : parseProgressRunStatusResult(result);
    run.finish({ code: 0 });
    await waitForRunEvents();
    return { text, data };
  }

  it.each([undefined, 'full'] as const)(
    'honors pretty on the launch response for detail %s',
    async (detail) => {
      const omitted = await launch({ detail });
      const compact = await launch({ detail, pretty: false });
      const pretty = await launch({ detail, pretty: true });

      expect(omitted.text).toBe(JSON.stringify(omitted.data));
      expect(compact.text).toBe(JSON.stringify(compact.data));
      expect(pretty.text).toBe(JSON.stringify(pretty.data, null, 2));

      for (const { data } of [omitted, compact, pretty]) {
        expect(data.runId).toMatch(/^run-/);
        expect(data.state).toBe('running');
        if (detail === 'full') expect(data).toHaveProperty('pid', 4321);
        else expect(data).not.toHaveProperty('pid');
      }
      expect(Object.keys(pretty.data)).toEqual(Object.keys(compact.data));
      expect(Object.keys(omitted.data)).toEqual(Object.keys(compact.data));
    }
  );

  it('formats a get_run_status poll of the same run identically apart from whitespace', async () => {
    const started = await launch({});
    const compact = await callText('get_run_status', {
      runId: started.data.runId,
      format: 'json',
    });
    const pretty = await callText('get_run_status', {
      runId: started.data.runId,
      format: 'json',
      pretty: true,
    });

    const parsed: unknown = JSON.parse(compact);
    expect(compact).toBe(JSON.stringify(parsed));
    expect(pretty).toBe(JSON.stringify(parsed, null, 2));
  });
});
