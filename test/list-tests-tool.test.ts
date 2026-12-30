import {
  buildListTestsCmd,
  listErrorTexts,
  parseFullListJson,
  parseListJson,
  parseListSummaryJson,
} from '../src/results.js';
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
    expect(buildListTestsCmd({ tag: '@smoke' })).toEqual([
      'npx',
      'playwright',
      'test',
      '--list',
      '--reporter=json',
      '--grep',
      '@smoke',
    ]);
  });

  it.each([
    [{ project: 'chromium' }, ['--project', 'chromium']],
    [{ project: ['Desktop *', 'mobile'] }, ['--project', 'Desktop *', '--project', 'mobile']],
    // The JSON report names the only project of a config without projects ''.
    [{ project: '' }, ['--project', '']],
    [{ spec: 'checkout.spec.ts:12' }, ['--', 'checkout.spec.ts:12']],
    [{ spec: '--config=other.ts' }, ['--', '--config=other.ts']],
    [{ grep: 'shows (total|tax)' }, ['--grep', 'shows (total|tax)']],
    [{ grepInvert: '@slow' }, ['--grep-invert', '@slow']],
    [
      { spec: 'checkout', grepInvert: '@slow', grep: 'total', project: ['a', 'b'] },
      [
        '--project',
        'a',
        '--project',
        'b',
        '--grep',
        'total',
        '--grep-invert',
        '@slow',
        '--',
        'checkout',
      ],
    ],
  ])('maps %j to CLI arguments', (filters, expected) => {
    expect(buildListTestsCmd(filters).slice(5)).toEqual(expected);
  });
});

/** Serializes a report with the top-level fields Playwright always writes. */
const jsonReport = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ config: {}, suites: [], errors: [], stats: {}, ...fields });

// One describe loop over two titles, configured for three projects. Playwright
// merges the projects of a test into one spec or repeats the spec per project.
const loopReport = (merged: boolean) => {
  const projects = ['chromium', 'firefox', 'webkit'];
  const spec = (names: string[]) => ({
    title: 'opens donate page',
    file: 'donate.spec.ts',
    line: 4,
    column: 5,
    tags: ['smoke'],
    tests: names.map((projectName) => ({ projectName, results: [] })),
  });
  return jsonReport({
    suites: [
      {
        title: 'donate.spec.ts',
        file: 'donate.spec.ts',
        specs: [],
        suites: ['signed in', 'signed out'].map((title) => ({
          title,
          file: 'donate.spec.ts',
          specs: merged ? [spec(projects)] : projects.map((name) => spec([name])),
        })),
      },
    ],
  });
};

describe('parseFullListJson', () => {
  it.each([true, false])('keeps every suite and project combination (merged: %s)', (merged) => {
    const entry = (state: string, project: string) => ({
      project,
      file: 'donate.spec.ts',
      line: 4,
      column: 5,
      suites: [state],
      title: 'opens donate page',
      tags: ['@smoke'],
    });
    expect(parseFullListJson(loopReport(merged))).toEqual({
      count: 6,
      logicalTestCount: 2,
      fileCount: 1,
      tests: ['signed in', 'signed out'].flatMap((state) =>
        ['chromium', 'firefox', 'webkit'].map((project) => entry(state, project))
      ),
    });
  });

  it('distinguishes tests that several spec files load from one helper', () => {
    const suite = (file: string) => ({
      title: file,
      file,
      specs: [
        {
          title: 'shared',
          file: 'helper.ts',
          line: 2,
          column: 3,
          tests: [{ projectName: 'chromium' }],
        },
      ],
    });
    const data = parseFullListJson(
      jsonReport({ suites: [suite('a.spec.ts'), suite('b.spec.ts')] })
    );
    // The CLI counts declaring files, so both tests are in one file.
    expect(data).toMatchObject({ count: 2, logicalTestCount: 2, fileCount: 1 });
    expect(data.tests.map(({ file, specFile }) => [file, specFile])).toEqual([
      ['helper.ts', 'a.spec.ts'],
      ['helper.ts', 'b.spec.ts'],
    ]);
  });

  it('keeps the loading spec when a helper declares a describe block', () => {
    const suite = (file: string) => ({
      title: file,
      file,
      specs: [],
      suites: [
        {
          title: 'outer',
          file: 'helper.ts',
          specs: [],
          suites: [
            {
              title: 'inner',
              file: 'helper.ts',
              specs: [
                {
                  title: 'shared',
                  file: 'helper.ts',
                  line: 4,
                  column: 5,
                  tests: [{ projectName: 'chromium' }],
                },
              ],
            },
          ],
        },
      ],
    });
    const data = parseFullListJson(
      jsonReport({ suites: [suite('a.spec.ts'), suite('b.spec.ts')] })
    );
    expect(data).toMatchObject({ count: 2, logicalTestCount: 2, fileCount: 1 });
    expect(data.tests).toMatchObject([
      { file: 'helper.ts', specFile: 'a.spec.ts', suites: ['outer', 'inner'] },
      { file: 'helper.ts', specFile: 'b.spec.ts', suites: ['outer', 'inner'] },
    ]);
  });

  it.each([
    ['one JSON log', '{"level":"info"}\n'],
    ['several JSON logs', '{"level":"info"}\n{\n  "a": {}\n}\n'],
    ['a log with a suites array', '{"suites":[]}\n'],
    ['a log with unbalanced quotes or braces', '{ say "hi }\n{ open\n'],
  ])('finds the report after %s', (_, log) => {
    const report = loopReport(true);
    expect(parseFullListJson(log + report)).toEqual(parseFullListJson(report));
    expect(parseListJson(log + report)).toEqual(parseListJson(report));
  });

  it.each(['{"level":"info"}', '{"suites":[]}', '{ open'])(
    'finds the report before a trailing %s log',
    (log) => {
      const report = loopReport(true);
      expect(parseFullListJson(`${report}\n${log}\n`)).toEqual(parseFullListJson(report));
      expect(parseListJson(`${report}\n${log}\n`)).toEqual(parseListJson(report));
    }
  );

  // Rescanning the output for every unclosed brace would exceed the test timeout.
  const unclosed = '{ open\n'.repeat(20_000);
  const padding = 'x'.repeat(1_000_000);

  it('finds a large report after many unclosed braces', () => {
    const report = jsonReport({ padding });
    expect(parseFullListJson(unclosed + report).count).toBe(0);
  });

  // Reaching the search limit takes several seconds on slow CI runners with coverage enabled.
  it('stops searching output with many unclosed braces and no report', () => {
    expect(() => parseFullListJson(unclosed + padding)).toThrow('too many unbalanced braces');
  }, 20_000);

  it.each(['{"level":"info"}', '{"suites":[]}'])('throws when only %s is printed', (log) => {
    expect(() => parseFullListJson(log)).toThrow('no JSON test report');
  });

  it('throws when a spec has no source location', () => {
    const report = { suites: [{ specs: [{ title: 't', line: 1, tests: [] }] }] };
    expect(() => parseFullListJson(jsonReport(report))).toThrow(/column/);
  });
});

// Two projects; login.spec.ts runs only in chromium, and both spec files load
// one test from a helper. Playwright groups the report by file, not by project.
const suiteReport = (() => {
  const spec = (title: string, file: string, projects: string[]) => ({
    title,
    file,
    line: 7,
    column: 3,
    tags: ['smoke'],
    tests: projects.map((projectName) => ({ projectName })),
  });
  const all = ['chromium', 'firefox'];
  return jsonReport({
    suites: [
      {
        title: 'cart.spec.ts',
        file: 'cart.spec.ts',
        specs: [spec('adds item', 'cart.spec.ts', all)],
        suites: [{ title: 'Shared', file: 'helper.ts', specs: [spec('shared', 'helper.ts', all)] }],
      },
      {
        title: 'login.spec.ts',
        file: 'login.spec.ts',
        specs: [spec('shared', 'helper.ts', ['chromium'])],
      },
    ],
  });
})();

const suiteSummary = {
  count: 5,
  logicalTestCount: 3,
  // Declaring files: cart.spec.ts and helper.ts.
  fileCount: 2,
  files: [
    { project: 'chromium', file: 'cart.spec.ts', tests: 2 },
    { project: 'chromium', file: 'login.spec.ts', tests: 1 },
    { project: 'firefox', file: 'cart.spec.ts', tests: 2 },
  ],
};

describe('parseListSummaryJson', () => {
  it('counts tests per project and loading spec file', () => {
    expect(parseListSummaryJson(suiteReport)).toEqual(suiteSummary);
  });

  it.each([true, false])('counts every project occurrence (merged: %s)', (merged) => {
    expect(parseListSummaryJson(loopReport(merged))).toEqual({
      count: 6,
      logicalTestCount: 2,
      fileCount: 1,
      files: ['chromium', 'firefox', 'webkit'].map((project) => ({
        project,
        file: 'donate.spec.ts',
        tests: 2,
      })),
    });
  });

  const oneSpec = (file: string, tests: unknown[]) => ({
    title: file,
    file,
    specs: [{ title: 't', file, line: 1, column: 1, tests }],
  });

  it('keeps projects that share a name apart', () => {
    const tests = [
      { projectId: 'a', projectName: 'a' },
      { projectId: 'a1', projectName: 'a' },
      { projectId: '', projectName: '' },
      { projectId: '3', projectName: '' },
    ];
    const data = parseListSummaryJson(jsonReport({ suites: [oneSpec('x.spec.ts', tests)] }));
    expect(data).toEqual({
      count: 4,
      logicalTestCount: 1,
      fileCount: 1,
      files: ['a', 'a', '', ''].map((project) => ({ project, file: 'x.spec.ts', tests: 1 })),
    });
  });

  it('gives an absolute path for a spec file outside the root test directory', () => {
    const suites = ['m/x.spec.ts', '../m/x.spec.ts'].map((file) =>
      oneSpec(file, [{ projectName: 'a' }])
    );
    const data = parseListSummaryJson(jsonReport({ config: { rootDir: '/p/tests' }, suites }));
    expect(data.files.map(({ file }) => file)).toEqual(['m/x.spec.ts', '/p/m/x.spec.ts']);
  });
});

describe('listErrorTexts', () => {
  it('returns messages and thrown values with their locations', () => {
    const errors = [
      { message: 'Error: No tests found' },
      { value: "'boom'", location: { file: '/p/a.spec.ts', line: 3, column: 1 } },
      {},
    ];
    expect(listErrorTexts(jsonReport({ errors }))).toEqual([
      'Error: No tests found',
      "'boom'\n    at /p/a.spec.ts:3:1",
    ]);
  });

  it.each(['', 'no json', '{"suites":[]}'])('returns nothing for %j', (stdout) => {
    expect(listErrorTexts(stdout)).toEqual([]);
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

    const data = parseListTestsResult(
      await client.callTool({ name: 'list_tests', arguments: { format: 'json' } })
    );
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
      arguments: { tag: '@smoke', timeout: 60_000, format: 'json' },
    });
    expect(parseListTestsResult(result)).toEqual({ count: 0, tests: [] });
    expect(spawnSyncMock.mock.calls[0][2]).toMatchObject({ timeout: 60_000 });
    const args = spawnSyncMock.mock.calls[0][1] as string[];
    expect(args).toContain('--grep');
    expect(args).toContain('@smoke');
  });

  it('returns the full inventory when requested', async () => {
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ stdout: loopReport(true) }));
    const result = await client.callTool({
      name: 'list_tests',
      arguments: { detail: 'full', format: 'json' },
    });
    expect(result.isError).toBeFalsy();
    const data = JSON.parse((result.content as TextContent[])[0].text);
    expect(data).toEqual(parseFullListJson(loopReport(true)));
  });

  it('summarizes tests by file and project when requested', async () => {
    spawnSyncMock.mockReturnValue(spawnSyncResult({ stdout: suiteReport }));
    const summary = async (args = {}) => {
      const result = await client.callTool({
        name: 'list_tests',
        arguments: { detail: 'summary', ...args },
      });
      expect(result.isError).toBeFalsy();
      return (result.content as TextContent[])[0].text;
    };
    expect(JSON.parse(await summary({ format: 'json' }))).toEqual(suiteSummary);
    expect(await summary()).toBe(
      [
        'count,logicalTestCount,fileCount,project,file,tests',
        '5,3,2,chromium,cart.spec.ts,2',
        ',,,chromium,login.spec.ts,1',
        ',,,firefox,cart.spec.ts,2',
      ].join('\n')
    );
  });

  it.each([
    { project: ['chromium', 'fire*'], spec: 'cart', grep: 'adds', grepInvert: 'slow' },
    { tag: '@smoke', timeout: 60_000 },
  ])('runs the same discovery for summary as for full with %j', async (filters) => {
    spawnSyncMock.mockReturnValue(spawnSyncResult({ stdout: suiteReport }));
    for (const detail of ['summary', 'full']) {
      const result = await client.callTool({
        name: 'list_tests',
        arguments: { ...filters, detail },
      });
      expect(result.isError).toBeFalsy();
    }
    const [summary, full] = spawnSyncMock.mock.calls;
    expect(summary).toEqual(full);
  });

  it('tells agents when to use each detail level', async () => {
    const { tools } = await client.listTools();
    const { description, inputSchema } = tools.find((tool) => tool.name === 'list_tests')!;
    expect(description).toContain('which files and projects have tests, use detail "summary"');
    expect(description).toContain('test titles, use "brief" or "full" with spec');
    expect(inputSchema.properties?.detail).toMatchObject({
      enum: ['summary', 'brief', 'full'],
      default: 'brief',
    });
  });

  it('keeps the brief response shape when filters are used', async () => {
    spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ stdout: loopReport(true) }));
    const result = await client.callTool({
      name: 'list_tests',
      arguments: {
        project: ['chromium', 'fire*'],
        spec: 'donate',
        grep: 'opens',
        grepInvert: 'x',
        format: 'json',
      },
    });
    expect(JSON.parse((result.content as TextContent[])[0].text)).toEqual({
      count: 2,
      tests: parseListJson(loopReport(true)),
    });
    expect((spawnSyncMock.mock.calls[0][1] as string[]).slice(4)).toEqual([
      '--project',
      'chromium',
      '--project',
      'fire*',
      '--grep',
      'opens',
      '--grep-invert',
      'x',
      '--',
      'donate',
    ]);
  });

  const noTestsFound = () =>
    spawnSyncResult({
      status: 1,
      stdout: jsonReport({ errors: [{ message: 'Error: No tests found' }] }),
    });

  it.each([
    { detail: 'full' },
    { detail: 'summary' },
    { detail: 'summary', tag: '@none' },
    { project: 'a' },
    { spec: 'a' },
    { grep: 'a' },
    { grepInvert: 'a' },
    { detail: 'full', tag: '@none' },
  ])('reports a CLI discovery failure for %j', async (args) => {
    spawnSyncMock.mockReturnValueOnce(noTestsFound());
    const result = await client.callTool({ name: 'list_tests', arguments: args });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toBe(
      'ERROR: Playwright test discovery failed (exit code 1): Error: No tests found'
    );
  });

  it.each([{ detail: 'full' }, { detail: 'summary' }, { grep: 'a' }])(
    'reports a missing report instead of an empty inventory for %j',
    async (args) => {
      spawnSyncMock.mockReturnValueOnce(spawnSyncResult({ stdout: '{"level":"info"}\n' }));
      const result = await client.callTool({ name: 'list_tests', arguments: args });
      expect(result.isError).toBe(true);
      expect((result.content as TextContent[])[0].text).toContain('no JSON test report');
    }
  );

  it('reports stderr when Playwright fails before writing a report', async () => {
    spawnSyncMock.mockReturnValueOnce(
      spawnSyncResult({
        status: 1,
        stdout: '{"errors":[{"message":"logged by the config"}]}',
        stderr: '\u001b[31mError: Project(s) "x" not found.\u001b[39m\n',
      })
    );
    const result = await client.callTool({ name: 'list_tests', arguments: { project: 'x' } });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toBe(
      'ERROR: Playwright test discovery failed (exit code 1): Error: Project(s) "x" not found.'
    );
  });

  it.each([{}, { tag: '@none' }])('still returns an empty list for %j', async (args) => {
    spawnSyncMock.mockReturnValueOnce(noTestsFound());
    const result = await client.callTool({
      name: 'list_tests',
      arguments: { ...args, format: 'json' },
    });
    expect(parseListTestsResult(result)).toEqual({ count: 0, tests: [] });
  });

  it.each([
    { tag: '@smoke', grep: 'total' },
    { project: [] },
    { spec: '' },
    { grep: '' },
    { grepInvert: '' },
    { detail: 'files' },
  ])('rejects %j before discovery', async (args) => {
    const result = await client.callTool({ name: 'list_tests', arguments: args });
    expect(result.isError).toBe(true);
    expect(spawnSyncMock).not.toHaveBeenCalled();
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
    const data = parseListTestsResult(
      await client.callTool({ name: 'list_tests', arguments: { format: 'json' } })
    );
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
