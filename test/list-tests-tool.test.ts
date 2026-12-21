import { buildListTestsCmd, parseListJson } from '../src/results.js';
import {
  client,
  parseListTestsResult,
  setupMcpClient,
  spawnSyncMock,
  spawnSyncResult,
} from './helpers/mcp.js';
import type { TextContent } from './helpers/mcp.js';
import { beforeEach, describe, expect, it } from 'vitest';

setupMcpClient();

describe('parseListJson — tag extraction', () => {
  it('returns each spec with @-prefixed tags', () => {
    const input = JSON.stringify({
      suites: [
        {
          title: 'nav.spec.ts',
          file: 'tests/nav.spec.ts',
          specs: [
            {
              title: 'home page loads',
              file: 'tests/nav.spec.ts',
              line: 6,
              tags: ['smoke', 'regression'],
              tests: [{ projectName: 'Chromium', results: [] }],
            },
          ],
        },
      ],
    });
    const tests = parseListJson(input);
    expect(tests).toEqual([
      {
        title: 'home page loads',
        file: 'tests/nav.spec.ts',
        suites: [],
        tags: ['@smoke', '@regression'],
      },
    ]);
  });

  it('deduplicates specs that appear once per project', () => {
    const spec = (projectName: string) => ({
      title: 'login succeeds',
      file: 'tests/auth.spec.ts',
      line: 5,
      tags: ['smoke'],
      tests: [{ projectName, results: [] }],
    });
    const input = JSON.stringify({
      suites: [
        {
          title: 'auth.spec.ts',
          file: 'tests/auth.spec.ts',
          specs: [spec('Chromium'), spec('Firefox'), spec('Webkit')],
        },
      ],
    });
    const tests = parseListJson(input);
    expect(tests).toHaveLength(1);
    expect(tests[0].tags).toEqual(['@smoke']);
  });

  // Shape of Playwright --list output for a test declared inside
  // `for (const state of ['signed in', 'signed out']) test.describe(state, ...)`,
  // with one file suite and one spec copy per configured project.
  it.each([[['chromium']], [['chromium', 'firefox', 'webkit']]])(
    'keeps same-location tests from distinct suites once each for projects %j',
    (projects) => {
      const loopSuite = (title: string) => ({
        title,
        file: 'collision.spec.js',
        line: 3,
        specs: projects.map((projectName) => ({
          title: 'opens donate page',
          file: 'collision.spec.js',
          line: 4,
          tags: [],
          tests: [{ projectName, results: [] }],
        })),
      });
      const input = JSON.stringify({
        suites: projects.map(() => ({
          title: 'collision.spec.js',
          file: 'collision.spec.js',
          specs: [],
          suites: [loopSuite('signed in'), loopSuite('signed out')],
        })),
      });
      expect(parseListJson(input)).toEqual([
        { title: 'opens donate page', file: 'collision.spec.js', suites: ['signed in'], tags: [] },
        { title: 'opens donate page', file: 'collision.spec.js', suites: ['signed out'], tags: [] },
      ]);
    }
  );

  it('reports the full nested suite hierarchy for identically titled tests', () => {
    const leaf = (title: string, line: number) => ({
      title,
      file: 'tests/a.spec.ts',
      line,
      specs: [
        {
          title: 'works',
          file: 'tests/a.spec.ts',
          line: 9,
          tags: [],
          tests: [{ projectName: 'Chromium', results: [] }],
        },
      ],
    });
    const input = JSON.stringify({
      suites: [
        {
          title: 'tests/a.spec.ts',
          file: 'tests/a.spec.ts',
          specs: [],
          suites: [
            { title: 'outer', specs: [], suites: [leaf('inner', 2), leaf('other', 5)] },
            { title: 'outer › inner', specs: [], suites: [leaf('x', 7)] },
          ],
        },
      ],
    });
    expect(parseListJson(input).map((t) => t.suites)).toEqual([
      ['outer', 'inner'],
      ['outer', 'other'],
      ['outer › inner', 'x'],
    ]);
  });

  it('flattens tags from nested suites', () => {
    const input = JSON.stringify({
      suites: [
        {
          title: 'nav.spec.ts',
          file: 'tests/nav.spec.ts',
          specs: [],
          suites: [
            {
              title: 'navigation',
              specs: [
                {
                  title: 'menu opens',
                  file: 'tests/nav.spec.ts',
                  line: 20,
                  tags: ['smoke'],
                  tests: [{ projectName: 'Chromium', results: [] }],
                },
              ],
            },
          ],
        },
      ],
    });
    const tests = parseListJson(input);
    expect(tests).toEqual([
      { title: 'menu opens', file: 'tests/nav.spec.ts', suites: ['navigation'], tags: ['@smoke'] },
    ]);
  });

  it('returns an empty tags array when a spec has no tags', () => {
    const input = JSON.stringify({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'untagged',
              file: 'tests/x.spec.ts',
              line: 1,
              tags: [],
              tests: [{ projectName: 'Chromium', results: [] }],
            },
          ],
        },
      ],
    });
    const tests = parseListJson(input);
    expect(tests).toEqual([{ title: 'untagged', file: 'tests/x.spec.ts', suites: [], tags: [] }]);
  });

  it('ignores leading non-JSON stdout pollution', () => {
    const json = JSON.stringify({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 't',
              file: 'tests/x.spec.ts',
              line: 1,
              tags: ['smoke'],
              tests: [{ projectName: 'Chromium', results: [] }],
            },
          ],
        },
      ],
    });
    const polluted = `◇ injected env (0) from .env\n◇ tip { override: true }\n${json}`;
    const tests = parseListJson(polluted);
    expect(tests).toHaveLength(1);
    expect(tests[0].tags).toEqual(['@smoke']);
  });

  it('throws when output contains no JSON object', () => {
    expect(() => parseListJson('no json here')).toThrow();
  });

  it('throws when JSON is malformed', () => {
    expect(() => parseListJson('{"suites": [')).toThrow();
  });

  it('throws when JSON has an unexpected reporter shape', () => {
    const malformed = JSON.stringify({
      suites: [
        {
          file: 'tests/x.spec.ts',
          specs: [{ title: 'missing line', tags: ['smoke'] }],
        },
      ],
    });
    expect(() => parseListJson(malformed)).toThrow();
  });

  it('ignores trailing warnings after the JSON body', () => {
    const json = JSON.stringify({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 't',
              file: 'tests/x.spec.ts',
              line: 1,
              tags: ['smoke'],
              tests: [{ projectName: 'Chromium', results: [] }],
            },
          ],
        },
      ],
    });
    const trailed = `${json}\n(node:123) DeprecationWarning: The something is deprecated\n`;
    const tests = parseListJson(trailed);
    expect(tests).toHaveLength(1);
    expect(tests[0].tags).toEqual(['@smoke']);
  });

  it('handles braces inside string values', () => {
    const json = JSON.stringify({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'renders {placeholder} and "quoted" text',
              file: 'tests/x.spec.ts',
              line: 1,
              tags: ['smoke'],
              tests: [{ projectName: 'Chromium', results: [] }],
            },
          ],
        },
      ],
    });
    const tests = parseListJson(json);
    expect(tests).toEqual([
      {
        title: 'renders {placeholder} and "quoted" text',
        file: 'tests/x.spec.ts',
        suites: [],
        tags: ['@smoke'],
      },
    ]);
  });

  it('throws when the opening brace has no matching close', () => {
    expect(() => parseListJson('prefix\n{"suites": [1, 2')).toThrow(/unbalanced/i);
  });
});

describe('buildListTestsCmd', () => {
  it('requests the JSON reporter with --list', () => {
    expect(buildListTestsCmd()).toEqual(['npx', 'playwright', 'test', '--list', '--reporter=json']);
  });

  it('appends --grep when a tag is provided', () => {
    expect(buildListTestsCmd('@smoke')).toEqual([
      'npx',
      'playwright',
      'test',
      '--list',
      '--reporter=json',
      '--grep',
      '@smoke',
    ]);
  });
});

describe('list_tests — via MCP client', () => {
  beforeEach(() => spawnSyncMock.mockClear());

  it('advertises an optional discovery timeout in milliseconds', async () => {
    const { tools } = await client.listTools();
    const schema = tools.find((tool) => tool.name === 'list_tests')!.inputSchema;
    expect(schema.required ?? []).not.toContain('timeout');
    expect(schema.properties?.timeout).toMatchObject({
      type: 'integer',
      default: 30_000,
      description: expect.stringContaining('milliseconds'),
    });
  });

  it('returns tests parsed from the JSON reporter output', async () => {
    const reporterJson = JSON.stringify({
      suites: [
        {
          title: 'nav.spec.ts',
          file: 'tests/nav.spec.ts',
          specs: [
            {
              title: 'home loads',
              file: 'tests/nav.spec.ts',
              line: 3,
              tags: ['smoke'],
              tests: [{ projectName: 'Chromium', results: [] }],
            },
          ],
        },
      ],
    });
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ stdout: reporterJson }));

    const data = parseListTestsResult(await client.callTool({ name: 'list_tests', arguments: {} }));
    expect(data.count).toBe(1);
    expect(data.tests[0]).toEqual({
      title: 'home loads',
      file: 'tests/nav.spec.ts',
      suites: [],
      tags: ['@smoke'],
    });
  });

  it('applies a longer discovery timeout alongside a tag filter', async () => {
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ stdout: '{"suites":[]}' }));
    const result = await client.callTool({
      name: 'list_tests',
      arguments: { tag: '@smoke', timeout: 60_000 },
    });
    expect(parseListTestsResult(result)).toEqual({ count: 0, tests: [] });
    expect(spawnSyncMock.mock.calls[0][2]).toMatchObject({ timeout: 60_000 });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    expect(args).toContain('--grep');
    expect(args).toContain('@smoke');
  });

  it('returns error when Playwright cannot be spawned', async () => {
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ error: new Error('ENOENT') }));
    const result = await client.callTool({ name: 'list_tests', arguments: {} });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('Failed to spawn Playwright');
  });

  it.each([0, -1, 1.5, '5000', null])('rejects timeout %j before discovery', async (timeout) => {
    const result = await client.callTool({ name: 'list_tests', arguments: { timeout } });
    expect(result.isError).toBe(true);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it.each([
    { args: {}, limit: 30_000 },
    { args: { timeout: 5_000 }, limit: 5_000 },
  ])('enforces and reports the $limit ms discovery timeout', async ({ args, limit }) => {
    const timeoutError = Object.assign(new Error('spawnSync npx ETIMEDOUT'), { code: 'ETIMEDOUT' });
    spawnSyncMock.mockReturnValueOnce(
      spawnSyncResult({
        status: null,
        signal: 'SIGTERM',
        error: timeoutError,
        stdout: '',
        stderr: '',
      })
    );
    const result = await client.callTool({ name: 'list_tests', arguments: args });
    expect(spawnSyncMock.mock.calls[0][2]).toMatchObject({ timeout: limit });
    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain(`exceeded the ${limit}ms timeout`);
    expect(text).not.toContain('Failed to spawn');
  });

  it('returns error when --list output cannot be parsed as JSON', async () => {
    spawnSyncMock.mockReturnValueOnce(
      spawnSyncResult({
        status: 0,
        stdout: 'no json here',
        stderr: 'some warning',
      })
    );
    const result = await client.callTool({ name: 'list_tests', arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('Failed to parse');
    expect(text).toContain('some warning');
  });

  it('returns a parse error when --list stdout is empty', async () => {
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult());
    const result = await client.callTool({ name: 'list_tests', arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('Failed to parse');
    expect(text).toMatch(/stderr:\s*$/);
  });

  it('returns zero tests when the reporter JSON has no suites field', async () => {
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ stdout: '{}' }));
    const data = parseListTestsResult(await client.callTool({ name: 'list_tests', arguments: {} }));
    expect(data).toEqual({ count: 0, tests: [] });
  });
});

describe('parseListJson — tag normalization edge cases', () => {
  it('preserves already @-prefixed tags without doubling', () => {
    const input = JSON.stringify({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'already prefixed',
              file: 'tests/x.spec.ts',
              line: 1,
              tags: ['@smoke'],
              tests: [{ projectName: 'Chromium', results: [] }],
            },
          ],
        },
      ],
    });
    expect(parseListJson(input)).toEqual([
      { title: 'already prefixed', file: 'tests/x.spec.ts', suites: [], tags: ['@smoke'] },
    ]);
  });

  it('defaults to an empty tags array when the tags field is missing', () => {
    const input = JSON.stringify({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'no tags field',
              file: 'tests/x.spec.ts',
              line: 1,
              tests: [{ projectName: 'Chromium', results: [] }],
            },
          ],
        },
      ],
    });
    expect(parseListJson(input)).toEqual([
      { title: 'no tags field', file: 'tests/x.spec.ts', suites: [], tags: [] },
    ]);
  });
});
