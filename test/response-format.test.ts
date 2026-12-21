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
    '%s returns compact JSON by default and with pretty false, two-space JSON with pretty true',
    async (name, args, arrange) => {
      arrange();
      const omitted = await callText(name, args);
      const compact = await callText(name, { ...args, pretty: false });
      const pretty = await callText(name, { ...args, pretty: true });

      const parsed: unknown = JSON.parse(omitted);
      expect(omitted).toBe(JSON.stringify(parsed));
      expect(omitted).not.toContain('\n');
      expect(compact).toBe(omitted);
      expect(pretty).toBe(JSON.stringify(parsed, null, 2));
      expect(JSON.parse(pretty)).toEqual(parsed);
    }
  );

  it('preserves whitespace inside string values in both formats', async () => {
    for (const pretty of [false, true]) {
      const failed = JSON.parse(await callText('get_failed_tests', { pretty }));
      expect(failed.tests[0].title).toBe(SPACED_TITLE);
      expect(failed.tests[0].failures[0].error).toBe(SPACED_TEXT);

      const attachment = JSON.parse(
        await callText('get_test_attachment', {
          testTitle: SPACED_TITLE,
          attachmentName: 'spaced',
          pretty,
        })
      );
      expect(attachment.content).toBe(SPACED_TEXT);
    }
  });

  it.each(TOOL_CASES)(
    '%s rejects a non-boolean pretty before running anything',
    async (name, args) => {
      resetSpawnState();
      spawnSyncMock.mockClear();
      for (const pretty of ['yes', 1, null]) {
        const result = await client.callTool({ name, arguments: { ...args, pretty } });
        expect(result.isError).toBe(true);
        expect((result.content as TextContent[])[0].text).toMatch(/pretty/);
      }
      expect(spawnSyncMock).not.toHaveBeenCalled();
      expect(spawnMock).not.toHaveBeenCalled();
    }
  );

  it('keeps existing error responses unchanged when pretty is supplied', async () => {
    for (const pretty of [false, true]) {
      const unknownRun = await client.callTool({
        name: 'get_run_status',
        arguments: { runId: 'run-missing', pretty },
      });
      expect(unknownRun.isError).toBe(true);
      expect((unknownRun.content as TextContent[])[0].text).toBe(
        'ERROR: Unknown runId: run-missing'
      );

      const missingTest = await client.callTool({
        name: 'get_test_attachment',
        arguments: { testTitle: 'nope', attachmentName: 'spaced', pretty },
      });
      expect(missingTest.isError).toBe(true);
      expect((missingTest.content as TextContent[])[0].text).toBe(
        'ERROR: Test not found in last report: "nope"'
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
      arguments: { wait: false, ...args },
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
    const compact = await callText('get_run_status', { runId: started.data.runId });
    const pretty = await callText('get_run_status', { runId: started.data.runId, pretty: true });

    const parsed: unknown = JSON.parse(compact);
    expect(compact).toBe(JSON.stringify(parsed));
    expect(pretty).toBe(JSON.stringify(parsed, null, 2));
  });
});
