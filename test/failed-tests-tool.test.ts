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
import type { FailureGroupsResponse } from '../src/csv-responses.js';
import type { FailedTestsResult, FullFailedTestsResult, TextContent } from './helpers/mcp.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

setupMcpClient();

async function query(args: Record<string, unknown>) {
  const result = await client.callTool({ name: 'get_failed_tests', arguments: args });
  return { isError: result.isError ?? false, text: (result.content as TextContent[])[0].text };
}

async function getJson(args: Record<string, unknown>) {
  const { isError, text } = await query({ ...args, format: 'json' });
  expect(isError).toBe(false);
  return JSON.parse(text);
}

describe('get_failed_tests', () => {
  let data: ReturnType<typeof parseFailedTestsResult>;

  beforeAll(async () => {
    data = parseFailedTestsResult(
      await client.callTool({ name: 'get_failed_tests', arguments: { format: 'json' } })
    );
  });

  it('guides agents from grouped errors to a single diagnostic or a limited page', async () => {
    const { tools } = await client.listTools();
    const tool = tools.find(({ name }) => name === 'get_failed_tests')!;
    expect(tool.description).toContain('detail "groups"');
    expect(tool.description).toContain('count (affected test/project pairs)');
    expect(tool.description).toContain('distinctErrors (unique first error messages)');
    for (const part of [
      'expected and received values',
      'diffs',
      'URL paths',
      'call log entries after the first',
      'spacing',
    ]) {
      expect(tool.description).toMatch(new RegExp(`Grouping ignores [^.]*${part}`));
    }
    expect(tool.description).toContain('no full list is needed to confirm that');
    expect(tool.description).toContain(
      'varying (CSV: varyingExpected, varyingReceived, ...) counts the distinct values of each ignored part that differs'
    );
    expect(tool.description).toContain('spacing is counted only when no other part differs');
    expect(tool.description).toContain('Similar messages can have different causes');
    expect(tool.description).toContain('Avoid unrestricted full lists');
    expect(tool.description).toMatch(/exampleId.*failureId.*full/);
    expect(tool.description).toContain(
      'withAdditionalErrors counts outcomes with more than one error'
    );
    expect(tool.description).toContain('missingFirstError those without a first error');
    expect(tool.description).toContain('each identify only the first such outcome');
    expect(tool.description).toMatch(/additionalErrorId, or missingFirstErrorId as failureId/);
    expect(tool.description).toMatch(/includeIds.*limit.*nextOffset.*offset/);
    expect(tool.description).toContain('spec filter is unsupported');
    expect(tool.inputSchema.properties?.detail).toMatchObject({ default: 'brief' });
    expect(tool.inputSchema.properties?.format).toMatchObject({ default: 'csv' });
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

describe('get_failed_tests — grouped detail', () => {
  const ASSERTION =
    'Error: Shared release\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: "current"\nReceived: "previous"';
  const TIMEOUT = 'Test timeout of 90000ms exceeded.';

  type Outcome = [project: string, status: string, message: string | null];

  /** One spec per entry, with one unexpected test for each of its outcomes. */
  function writeFailures(specs: Outcome[][]) {
    writeCustomReport({
      suites: [
        {
          title: 'a.spec.ts',
          file: 'a.spec.ts',
          specs: specs.map((outcomes, i) => ({
            title: `test ${i}`,
            file: 'a.spec.ts',
            line: i + 1,
            ok: false,
            tests: outcomes.map(([projectName, status, message]) => ({
              projectName,
              status: 'unexpected',
              results: [
                { status, duration: 1, ...(message === null ? {} : { error: { message } }) },
              ],
            })),
          })),
        },
      ],
      stats: { expected: 0, unexpected: specs.length, skipped: 0, duration: 1 },
    });
  }

  const getGroups = (): Promise<FailureGroupsResponse> => getJson({ detail: 'groups' });

  afterEach(() => writeDefaultReport());

  it('groups 129 identical assertions and one timeout, largest group first', async () => {
    writeFailures([
      [['chromium', 'timedOut', TIMEOUT]],
      ...Array.from({ length: 129 }, (): Outcome[] => [['chromium', 'failed', ASSERTION]]),
    ]);
    const data = await getGroups();
    expect(data).toEqual({
      failedCount: 130,
      groups: [
        {
          groupId: 'G1',
          count: 129,
          project: 'chromium',
          status: 'failed',
          error: ASSERTION,
          distinctErrors: 1,
          exampleId: expect.stringMatching(/^F2-[0-9a-f]{8}$/),
          withAdditionalErrors: 0,
          missingFirstError: 0,
        },
        {
          groupId: 'G2',
          count: 1,
          project: 'chromium',
          status: 'timedOut',
          error: TIMEOUT,
          distinctErrors: 1,
          exampleId: expect.stringMatching(/^F1-[0-9a-f]{8}$/),
          withAdditionalErrors: 0,
          missingFirstError: 0,
        },
      ],
    });
    // Grouping is deterministic, and includeIds adds nothing.
    expect(await getJson({ detail: 'groups', includeIds: true })).toEqual(data);
  });

  it('counts the distinct errors of a group and keeps each one available', async () => {
    const errors = ['one', 'two', 'two', 'three'].map((value) =>
      ASSERTION.replace('previous', value)
    );
    writeFailures(errors.map((error) => [['chromium', 'failed', `\x1b[31m${error}\x1b[39m`]]));

    const { groups } = await getGroups();
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({
      count: 4,
      distinctErrors: 3,
      varying: { received: 3 },
      error: errors[0],
    });

    const example = await getJson({ detail: 'full', failureId: groups[0].exampleId });
    expect(example.tests[0].failures[0].errors).toEqual([errors[0]]);
    const { tests } = await getJson({ detail: 'brief' });
    expect(
      tests.map(({ failures }: { failures: Array<{ error: string }> }) => failures[0].error)
    ).toEqual(errors);
  });

  it.each([10, 258])('shows that only the expected values of %i failures differ', async (count) => {
    const errors = Array.from({ length: count }, (_, i) =>
      ASSERTION.replace('current', `revision-${i}`)
    );
    writeFailures(errors.map((error) => [['chromium', 'failed', error]]));
    // The response has one entry per varying part, whatever the size of the group.
    expect(await getGroups()).toEqual({
      failedCount: count,
      groups: [
        {
          groupId: 'G1',
          count,
          project: 'chromium',
          status: 'failed',
          error: errors[0],
          distinctErrors: count,
          varying: { expected: count },
          exampleId: expect.stringMatching(/^F1-[0-9a-f]{8}$/),
          withAdditionalErrors: 0,
          missingFirstError: 0,
        },
      ],
    });
  });

  // The expected responses are those from before `varying` was added.
  it('changes nothing but the varying parts', async () => {
    const error = (value: string) => ASSERTION.replace('previous', value);
    const cell = (value: string) =>
      `"${error(value).replaceAll('\n', '\\n').replaceAll('"', '""')}"`;
    writeFailures([
      [
        ['chromium', 'failed', error('one')],
        ['firefox', 'timedOut', TIMEOUT],
      ],
      [['chromium', 'failed', error('two')]],
      [['chromium', 'passed', null]],
    ]);
    const read = async (args: Record<string, unknown>) =>
      (await query(args)).text.replace(/(F\d+)-[0-9a-f]{8}/g, '$1');

    expect(await read({ includeIds: true })).toBe(
      [
        'failedCount,id,title,file,project,status,error',
        `3,F1,test 0,a.spec.ts,chromium,failed,${cell('one')}`,
        `,F2,test 0,a.spec.ts,firefox,timedOut,${TIMEOUT}`,
        `,F3,test 1,a.spec.ts,chromium,failed,${cell('two')}`,
        ',F4,test 2,a.spec.ts,chromium,passed,',
      ].join('\n')
    );
    expect(await read({ detail: 'full' })).toBe(
      [
        'failedCount,title,file,project,status,error1',
        `3,test 0,a.spec.ts,chromium,failed,${cell('one')}`,
        `,test 0,a.spec.ts,firefox,timedOut,${TIMEOUT}`,
        `,test 1,a.spec.ts,chromium,failed,${cell('two')}`,
        ',test 2,a.spec.ts,chromium,passed,',
      ].join('\n')
    );

    const group = {
      groupId: 'G1',
      count: 2,
      project: 'chromium',
      status: 'failed',
      error: error('one') as string | null,
      distinctErrors: 2,
      exampleId: 'F1',
      withAdditionalErrors: 0,
      missingFirstError: 0,
    };
    const groups = [
      group,
      {
        ...group,
        ...{ groupId: 'G2', count: 1, project: 'firefox', status: 'timedOut', error: TIMEOUT },
        ...{ distinctErrors: 1, exampleId: 'F2' },
      },
      {
        ...group,
        ...{ groupId: 'G3', count: 1, status: 'passed', error: null, distinctErrors: 0 },
        ...{ exampleId: 'F4', missingFirstError: 1, missingFirstErrorId: 'F4' },
      },
    ];
    const json = JSON.parse(await read({ detail: 'groups', format: 'json' }));
    for (const entry of json.groups) delete entry.varying;
    expect(json).toEqual({ failedCount: 3, groups });

    const { header, rows } = readCsv(await read({ detail: 'groups' }));
    const names = header.filter((name) => !name.startsWith('varying'));
    expect(names).toEqual([
      ...['failedCount', 'groupId', 'count', 'project', 'status', 'error', 'distinctErrors'],
      ...['exampleId', 'withAdditionalErrors', 'missingFirstError', 'missingFirstErrorId'],
    ]);
    expect(rows.map((row) => names.map((name) => row[name]))).toEqual(
      groups.map((entry: Record<string, unknown>, i) =>
        names.map((name) => {
          const value = name === 'failedCount' ? (i === 0 ? 3 : null) : (entry[name] ?? null);
          return typeof value === 'number' ? String(value) : value;
        })
      )
    );
  });

  it('compares the errors of each group separately', async () => {
    writeFailures([
      [
        ['chromium', 'failed', ASSERTION],
        ['firefox', 'failed', ASSERTION],
      ],
      [
        ['chromium', 'failed', ASSERTION],
        ['firefox', 'failed', ASSERTION.replace('previous', 'other')],
      ],
      [['chromium', 'passed', null]],
      [['chromium', 'passed', null]],
    ]);
    const { groups } = await getGroups();
    expect(groups.map(({ project, varying }) => [project, varying])).toEqual([
      ['chromium', undefined],
      ['firefox', { received: 2 }],
      ['chromium', undefined],
    ]);
    expect(groups[0]).not.toHaveProperty('varying');
    expect(groups[2]).not.toHaveProperty('varying');
  });

  it('keeps projects and statuses apart and counts one failure per project', async () => {
    writeFailures([
      [
        ['chromium', 'failed', ASSERTION],
        ['firefox', 'failed', ASSERTION],
      ],
      [
        ['chromium', 'failed', ASSERTION],
        ['firefox', 'interrupted', ASSERTION],
      ],
    ]);
    const { failedCount, groups } = await getGroups();
    expect(failedCount).toBe(2);
    expect(groups).toMatchObject([
      { groupId: 'G1', count: 2, project: 'chromium', status: 'failed' },
      { groupId: 'G2', count: 1, project: 'firefox', status: 'failed' },
      { groupId: 'G3', count: 1, project: 'firefox', status: 'interrupted' },
    ]);
  });

  it('groups failures without an error, apart from those with an empty one', async () => {
    writeFailures([
      [['chromium', 'passed', null]],
      [['chromium', 'passed', null]],
      [['chromium', 'passed', '']],
    ]);
    expect((await getGroups()).groups).toMatchObject([
      { count: 2, status: 'passed', error: null, distinctErrors: 0 },
      { count: 1, status: 'passed', error: '', distinctErrors: 1 },
    ]);
  });

  it('returns no groups when nothing failed', async () => {
    writeFailures([]);
    expect(await getGroups()).toEqual({ failedCount: 0, groups: [] });
  });

  it('rejects a failureId', async () => {
    writeFailures([[['chromium', 'failed', ASSERTION]]]);
    const [{ exampleId }] = (await getGroups()).groups;
    expect(await query({ detail: 'groups', failureId: exampleId })).toEqual({
      isError: true,
      text: 'ERROR: failureId cannot be combined with detail "groups". Use detail "brief" or "full" to return one failure.',
    });
  });
});

describe('get_failed_tests — exceptions in groups', () => {
  type Attempt = { status: string; error?: { message: string }; errors?: { message: string }[] };
  type Test = { project?: string; outcome?: string; attempts: Attempt[] };

  /** An attempt whose primary error is the first message, as Playwright reports it. */
  const attempt = (messages: string[], status = 'failed'): Attempt => ({
    status,
    ...(messages.length > 0
      ? { error: { message: messages[0] }, errors: messages.map((message) => ({ message })) }
      : {}),
  });
  /** An attempt with errors but no primary one. */
  const withoutPrimary = (messages: string[]): Attempt => ({
    status: 'failed',
    errors: messages.map((message) => ({ message })),
  });
  const failing = (...messages: string[]): Test[] => [{ attempts: [attempt(messages)] }];

  function writeSpecs(specs: Test[][], duration = 1) {
    writeCustomReport({
      suites: [
        {
          title: 'a.spec.ts',
          file: 'a.spec.ts',
          specs: specs.map((tests, i) => ({
            title: `test ${i + 1}`,
            file: 'a.spec.ts',
            line: i + 1,
            ok: false,
            tests: tests.map(({ project = 'chromium', outcome = 'unexpected', attempts }) => ({
              projectName: project,
              status: outcome,
              results: attempts.map((result) => ({ ...result, duration: 1 })),
            })),
          })),
        },
      ],
      stats: { expected: 0, unexpected: specs.length, skipped: 0, duration },
    });
  }

  const getGroups = async (): Promise<FailureGroupsResponse['groups']> =>
    (await getJson({ detail: 'groups' })).groups;

  /** The number an ID gives to its outcome in report order. */
  const position = (id: string | undefined) => Number(/^F(\d+)-[0-9a-f]{8}$/.exec(id ?? '')?.[1]);

  afterEach(() => writeDefaultReport());

  it('finds the only failure of 257 with an additional error', async () => {
    writeSpecs(
      Array.from({ length: 257 }, (_, i) =>
        i === 182 ? failing('shared', 'only here') : failing('shared')
      )
    );
    const groups = await getGroups();
    expect(groups).toHaveLength(1);
    const [group] = groups;
    expect(group).toMatchObject({
      count: 257,
      distinctErrors: 1,
      withAdditionalErrors: 1,
      missingFirstError: 0,
    });
    expect(position(group.exampleId)).toBe(1);
    expect(position(group.additionalErrorId)).toBe(183);
    expect(group).not.toHaveProperty('missingFirstErrorId');

    const { failedCount, tests } = await getJson({
      detail: 'full',
      failureId: group.additionalErrorId,
    });
    expect(failedCount).toBe(257);
    expect(tests).toMatchObject([
      {
        title: 'test 183',
        failures: [{ id: group.additionalErrorId, errors: ['shared', 'only here'] }],
      },
    ]);
    expect(tests[0].failures).toHaveLength(1);
  });

  it('counts outcomes, not errors, and identifies the first one', async () => {
    writeSpecs([
      failing('a'),
      failing('a', 'b'),
      failing('a', 'b', 'c'),
      failing('a', 'b', 'c', 'd'),
    ]);
    const [group] = await getGroups();
    expect(group).toMatchObject({ count: 4, withAdditionalErrors: 3 });
    expect(position(group.additionalErrorId)).toBe(2);
  });

  it('counts missing first errors, but not empty ones', async () => {
    const passing = (...messages: string[]): Test[] => [
      { attempts: [attempt(messages, 'passed')] },
    ];
    writeSpecs([passing(''), passing(), passing(), passing(), [{ attempts: [] }]]);
    const groups = await getGroups();
    expect(groups).toMatchObject([
      { count: 3, status: 'passed', error: null, distinctErrors: 0, missingFirstError: 3 },
      { count: 1, status: 'passed', error: '', distinctErrors: 1, missingFirstError: 0 },
      { count: 1, status: 'unknown', error: null, distinctErrors: 0, missingFirstError: 1 },
    ]);
    expect(groups.map(({ missingFirstErrorId }) => position(missingFirstErrorId))).toEqual([
      2,
      NaN,
      5,
    ]);
    expect(groups.map(({ withAdditionalErrors }) => withAdditionalErrors)).toEqual([0, 0, 0]);

    const failureId = groups[0].missingFirstErrorId;
    const selected = { id: failureId, project: 'chromium', status: 'passed', attachments: [] };
    expect((await getJson({ failureId })).tests).toEqual([
      { title: 'test 2', file: 'a.spec.ts', failures: [{ ...selected, error: null }] },
    ]);
    expect((await getJson({ detail: 'full', failureId })).tests).toEqual([
      { title: 'test 2', file: 'a.spec.ts', failures: [{ ...selected, errors: [] }] },
    ]);
  });

  it('counts an outcome with both exceptions twice', async () => {
    writeSpecs([
      [{ attempts: [withoutPrimary(['one'])] }],
      [{ attempts: [withoutPrimary(['one', 'two'])] }],
    ]);
    const [group] = await getGroups();
    expect(group).toMatchObject({ count: 2, withAdditionalErrors: 1, missingFirstError: 2 });
    expect(position(group.additionalErrorId)).toBe(2);
    expect(position(group.missingFirstErrorId)).toBe(1);

    writeSpecs([[{ attempts: [withoutPrimary(['one', 'two'])] }]]);
    const [both] = await getGroups();
    expect(both).toMatchObject({ withAdditionalErrors: 1, missingFirstError: 1 });
    expect(both.additionalErrorId).toBe(both.missingFirstErrorId);
    const { tests } = await getJson({ detail: 'full', failureId: both.additionalErrorId });
    expect(tests[0].failures).toMatchObject([{ errors: ['one', 'two'] }]);
  });

  it('counts the final attempt of each unexpected project outcome', async () => {
    const one = attempt(['a']);
    const two = attempt(['a', 'b']);
    writeSpecs([
      [
        // The additional error is gone by the final attempt.
        { project: 'chromium', attempts: [two, one] },
        // It appears only in the final attempt.
        { project: 'firefox', attempts: [one, two] },
        // A recovered retry and an expected failure are not unexpected outcomes.
        { project: 'webkit', outcome: 'flaky', attempts: [two, attempt([], 'passed')] },
        { project: 'webkit', outcome: 'expected', attempts: [two] },
      ],
      [
        { project: 'chromium', attempts: [attempt([], 'failed'), one] },
        { project: 'firefox', attempts: [two, two] },
      ],
    ]);
    const groups = await getGroups();
    expect(groups).toMatchObject([
      { count: 2, project: 'chromium', withAdditionalErrors: 0, missingFirstError: 0 },
      { count: 2, project: 'firefox', withAdditionalErrors: 2, missingFirstError: 0 },
    ]);
    expect(groups[0]).not.toHaveProperty('additionalErrorId');
    expect(position(groups[1].additionalErrorId)).toBe(2);
  });

  it.each(['csv', 'json'])('rejects exception IDs from a replaced report in %s', async (format) => {
    const specs = [failing('a', 'b'), [{ attempts: [attempt([], 'passed')] }]];
    writeSpecs(specs);
    const groups = await getGroups();
    const ids = [groups[0].additionalErrorId, groups[1].missingFirstErrorId];
    expect(ids.map(position)).toEqual([1, 2]);

    writeSpecs(specs, 2);
    for (const failureId of ids) {
      const { isError, text } = await query({ detail: 'full', failureId, format });
      expect(isError).toBe(true);
      expect(text).toContain(`failureId "${failureId}" belongs to a different report`);
    }
  });
});

describe('get_failed_tests — pagination', () => {
  const COUNT = 258;

  /**
   * One failed spec per index. Every fifth fails in two projects, and titles
   * repeat, so neither rows nor titles can stand in for specs.
   */
  function writeFailedSpecs(count: number) {
    const unexpected = (projectName: string, i: number) => ({
      projectName,
      status: 'unexpected',
      results: [{ status: 'failed', duration: 1, error: { message: `error ${i}` } }],
    });
    writeCustomReport({
      suites: [
        {
          title: 'a.spec.ts',
          file: 'a.spec.ts',
          specs: Array.from({ length: count }, (_, i) => ({
            title: `test ${i % 100}`,
            file: 'a.spec.ts',
            line: i + 1,
            ok: false,
            tests: [
              unexpected('chromium', i),
              ...(i % 5 === 0 ? [unexpected('firefox', i)] : []),
              { projectName: 'webkit', status: 'expected', results: [] },
            ],
          })),
        },
      ],
      stats: { expected: count, unexpected: count, skipped: 0, duration: 1 },
    });
  }

  beforeEach(() => writeFailedSpecs(COUNT));
  afterEach(() => writeDefaultReport());

  describe.each(['brief', 'full'])('%s detail', (detail) => {
    it('returns the first page', async () => {
      const all = await getJson({ detail });
      const page = await getJson({ detail, offset: 0, limit: 5 });
      expect(page).toEqual({
        failedCount: COUNT,
        total: COUNT,
        offset: 0,
        limit: 5,
        nextOffset: 5,
        tests: all.tests.slice(0, 5),
      });
    });

    // 6 divides 258, so the last page is full; 5 leaves a partial one.
    it.each([1, 5, 6, COUNT, COUNT + 1])(
      'returns every spec once, in order, in pages of %i',
      async (limit) => {
        const args = { detail, includeIds: true };
        const all = await getJson(args);
        expect(all.tests).toHaveLength(COUNT);

        const tests: unknown[] = [];
        let pages = 0;
        for (let offset: number | null = 0; offset !== null; pages++) {
          const page = await getJson({ ...args, offset, limit });
          expect(page).toMatchObject({ failedCount: COUNT, total: COUNT, offset, limit });
          tests.push(...page.tests);
          if (page.nextOffset !== null) expect(page.nextOffset).toBe(tests.length);
          offset = page.nextOffset;
        }
        expect(pages).toBe(Math.ceil(COUNT / limit));
        expect(tests).toEqual(all.tests);
      }
    );

    it('returns a partial final page without a continuation', async () => {
      const page = await getJson({ detail, offset: 255, limit: 5 });
      expect(page).toMatchObject({ total: COUNT, offset: 255, limit: 5, nextOffset: null });
      expect(page.tests).toHaveLength(3);
    });

    it.each([COUNT, COUNT + 1, Number.MAX_SAFE_INTEGER])(
      'returns an empty page for offset %i',
      async (offset) => {
        expect(await getJson({ detail, offset, limit: 5 })).toEqual({
          failedCount: COUNT,
          total: COUNT,
          offset,
          limit: 5,
          nextOffset: null,
          tests: [],
        });
      }
    );

    it('returns an empty page for a report without failures', async () => {
      writeFailedSpecs(0);
      expect(await getJson({ detail, offset: 0, limit: 5 })).toEqual({
        failedCount: 0,
        total: 0,
        offset: 0,
        limit: 5,
        nextOffset: null,
        tests: [],
      });
    });

    it('keeps the project outcomes of a spec on one page', async () => {
      const { tests } = await getJson({ detail, offset: 5, limit: 1 });
      expect(tests).toHaveLength(1);
      expect(tests[0].failures.map(({ project }: { project: string }) => project)).toEqual([
        'chromium',
        'firefox',
      ]);
    });

    it('returns the complete response without pagination fields by default', async () => {
      const all = await getJson({ detail });
      expect(Object.keys(all)).toEqual(['failedCount', 'tests']);
      expect(all.tests).toHaveLength(COUNT);
    });
  });

  it('starts at the first spec when only a limit is given', async () => {
    expect(await getJson({ limit: 5 })).toEqual(await getJson({ offset: 0, limit: 5 }));
  });

  it('returns all remaining specs when only an offset is given', async () => {
    const page = await getJson({ offset: 250 });
    expect(page).toMatchObject({ total: COUNT, offset: 250, limit: null, nextOffset: null });
    expect(page.tests).toEqual((await getJson({})).tests.slice(250));
  });

  it('paginates the selection of a failureId and counts it in total', async () => {
    const { tests } = await getJson({ includeIds: true, offset: 5, limit: 1 });
    const failureId = tests[0].failures[1].id;
    const page = await getJson({ failureId, limit: 5 });
    expect(page).toMatchObject({ failedCount: COUNT, total: 1, offset: 0, nextOffset: null });
    expect(page.tests).toMatchObject([{ failures: [{ id: failureId, project: 'firefox' }] }]);

    expect(await getJson({ failureId, offset: 1, limit: 5 })).toMatchObject({
      failedCount: COUNT,
      total: 1,
      nextOffset: null,
      tests: [],
    });
  });

  it.each([
    [{ offset: -1 }, 'offset'],
    [{ offset: 1.5 }, 'offset'],
    [{ limit: 0 }, 'limit'],
    [{ limit: -5 }, 'limit'],
    [{ limit: 2.5 }, 'limit'],
  ])('rejects %o', async (args, field) => {
    const { isError, text } = await query(args);
    expect(isError).toBe(true);
    expect(text).toMatch(new RegExp(`validation error.*${field}: .*expected`, 'is'));
  });

  it.each([{ offset: 0 }, { limit: 5 }])('rejects %o with grouped detail', async (args) => {
    expect(await query({ detail: 'groups', ...args })).toEqual({
      isError: true,
      text: 'ERROR: offset and limit cannot be combined with detail "groups". Use detail "brief" or "full" to page through failures.',
    });
  });
});
