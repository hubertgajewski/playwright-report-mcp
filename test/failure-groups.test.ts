import { describe, expect, it } from 'vitest';
import { splitError, varyingParts } from '../src/failure-groups.js';

const errorPattern = (error: string) => splitError(error).pattern;

// Messages as Playwright writes them, without ANSI codes.
const toBe = (values: string) =>
  `Error: Release check\n\nexpect(received).toBe(expected) // Object.is equality\n\n${values}`;

const toContain = (values: string) =>
  `Error: expect(received).toContain(expected) // indexOf\n\n${values}`;

const toHaveText = (locator: string, values: string, log = '') =>
  `Error: expect(locator).toHaveText(expected) failed\n\nLocator:  ${locator}\n${values}\nTimeout:  5000ms\n\nCall log:\n  - Expect "toHaveText" with timeout 5000ms\n  - waiting for ${locator}\n${log}`;

const click = (locator: string, log = '') =>
  `TimeoutError: locator.click: Timeout 5000ms exceeded.\nCall log:\n  - waiting for ${locator}\n${log}`;

const goto = (url: string, reason = 'net::ERR_CONNECTION_REFUSED') =>
  `Error: page.goto: ${reason} at ${url}\nCall log:\n  - navigating to "${url}", waiting until "load"\n`;

describe('splitError', () => {
  it.each([
    [
      'expected and received values',
      toBe('Expected: "revision-9f30ed8c"\nReceived: "current"'),
      toBe('Expected: "revision-0a4acbcc"\nReceived: "previous"'),
    ],
    [
      'values printed as a diff',
      toBe('Expected: "a"\nReceived: "b"'),
      toBe('- Expected  - 1\n+ Received  + 1\n\n  a\n\n  b\n- d: 1\n+ c'),
    ],
    [
      'diffs with padded line counts',
      toBe('- Expected  -  3\n+ Received  + 12\n\n- a\n+ b'),
      toBe('- Expected  - 12\n+ Received  +  0\n\n- a'),
    ],
    [
      'diffs with labeled headers',
      toHaveText(
        "locator('p')",
        '- Expected substring  - 1\n+ Received string     + 2\n\n- Saved\n+ a\n+ b'
      ),
      toHaveText(
        "locator('p')",
        '- Expected substring  - 1\n+ Received string     + 3\n\n- Saved\n+ a\n+ c\n+ d'
      ),
    ],
    [
      'settled promise values',
      'Error: expect(received).rejects.toThrow()\n\nReceived promise resolved instead of rejected\nResolved to value: 3',
      'Error: expect(received).rejects.toThrow()\n\nReceived promise resolved instead of rejected\nResolved to value: 4',
    ],
    [
      'multiline values with blank lines',
      toContain('Expected substring: "zz"\nReceived string:    "a\n\nb: 1\nc"'),
      toContain('Expected substring: "yy"\nReceived string:    "d"'),
    ],
    [
      'string values with lines that look like sections or labels',
      toContain(
        'Expected substring: "zz"\nReceived string:    "say \\"a\nError: one\nExpected: 1"'
      ),
      toContain('Expected substring: "zz"\nReceived string:    "page\nTimeout: \\"q\\" \\\\\nb"'),
    ],
    [
      'strings inside other values',
      toContain('Expected value: "zz"\nReceived array: ["page\nError: one\nb"]'),
      toContain('Expected value: "zz"\nReceived array: ["page\nError: two\nb"]'),
    ],
    [
      'values in the format of older Playwright versions',
      'Error: Timed out 5000ms waiting for expect(locator).toHaveText(expected)\n\nExpected: "a"\nReceived: "b"',
      'Error: Timed out 5000ms waiting for expect(locator).toHaveText(expected)\n\nExpected: "a"\nReceived: "c"',
    ],
    [
      'values with CRLF line endings',
      toBe('- Expected  - 1\n+ Received  + 1\n\n- a\n+ b').replaceAll('\n', '\r\n'),
      toBe('- Expected  - 1\n+ Received  + 1\n\n- a\n+ c'),
    ],
    [
      'call log retries',
      toHaveText(
        "locator('p')",
        'Expected: "bye"\nReceived: "hello"',
        '    3 × locator resolved to <p>hello</p>\n      - unexpected value "hello"\n'
      ),
      toHaveText("locator('p')", 'Expected: "bye"\nReceived: "hi"'),
    ],
    [
      'retries of an action',
      click("locator('button')", '    - locator resolved to <button disabled>a</button>\n'),
      click("locator('button')"),
    ],
    [
      'URL paths, queries and fragments',
      goto('http://localhost:3000/learn?x=1#top'),
      goto('http://localhost:3000'),
    ],
    [
      'URL paths with an apostrophe',
      goto("http://localhost:3000/users/O'Neil/edit"),
      goto("http://localhost:3000/users/O'Brien"),
    ],
    [
      'URL paths with quoted keys',
      goto("http://localhost:3000/Customers('ALFKI')/Orders"),
      goto("http://localhost:3000/Customers('ALFKI')/Products"),
    ],
    [
      'paths of quoted URLs',
      "Error: cannot load 'http://a.test/x', status 404",
      "Error: cannot load 'http://a.test/y', status 404",
    ],
  ])('ignores %s', (_, a, b) => {
    expect(a).not.toBe(b);
    expect(errorPattern(a)).toBe(errorPattern(b));
  });

  it.each([
    [
      'assertion messages',
      toBe('Expected: 1\nReceived: 2'),
      toBe('Expected: 1\nReceived: 2').replace('Release', 'Price'),
    ],
    [
      'matchers',
      toBe('Expected: 1\nReceived: 2'),
      toBe('Expected: 1\nReceived: 2').replace('toBe', 'toEqual'),
    ],
    [
      'matchers after a custom message that looks like a value',
      toBe('Expected: 1\nReceived: 2').replace('check', 'check\nExpected status: success'),
      toBe('Expected: 1\nReceived: 2')
        .replace('check', 'check\nExpected status: success')
        .replace('toBe', 'toEqual'),
    ],
    [
      'matchers after a custom message that starts like an assertion',
      toBe('Expected: 1\nReceived: 2').replace(
        'Release check',
        'expect(page) to load\nExpected: success'
      ),
      toBe('Expected: 1\nReceived: 2')
        .replace('Release check', 'expect(page) to load\nExpected: success')
        .replace('toBe', 'toEqual'),
    ],
    ...['Call log: see below', 'Call log:\n', 'Call log:\n- step'].map((message) => [
      `matchers after the custom message ${JSON.stringify(message)}`,
      toBe('Expected: 1\nReceived: 2').replace('check', `check\n${message}`),
      toBe('Expected: 1\nReceived: 2')
        .replace('check', `check\n${message}`)
        .replace('toBe', 'toEqual'),
    ]),
    [
      'text after a quoted URL',
      "Error: cannot load 'http://a.test/x', status 404",
      "Error: cannot load 'http://a.test/x', status 500",
    ],
    [
      'locators after a regular expression with a quote',
      toHaveText("locator('p')", 'Expected pattern: /a"b/\nReceived string:  "c"'),
      toHaveText("locator('h1')", 'Expected pattern: /a"b/\nReceived string:  "c"'),
    ],
    [
      'timeouts after a negated regular expression with a quote',
      toHaveText("locator('p')", 'Expected pattern: not /"/\nReceived string: "\\"a\\""'),
      toHaveText("locator('p')", 'Expected pattern: not /"/\nReceived string: "\\"a\\""').replace(
        'Timeout:  5000ms',
        'Timeout:  9000ms'
      ),
    ],
    [
      'asserted locators',
      toHaveText("locator('p')", 'Expected: "bye"\nReceived: "hello"'),
      toHaveText("locator('h1')", 'Expected: "bye"\nReceived: "hello"'),
    ],
    [
      'wrong text and a missing element',
      toHaveText("locator('p')", 'Expected: "bye"\nReceived: "hello"'),
      toHaveText("locator('p')", 'Expected: "bye"\nError: element(s) not found'),
    ],
    [
      'a wrong error and no error',
      'Error: expect(received).toThrow(expected)\n\nExpected substring: "x"\nReceived message:   "y"',
      'Error: expect(received).toThrow(expected)\n\nExpected substring: "x"\n\nReceived function did not throw',
    ],
    ['clicked locators', click("getByText('Save')"), click("getByText('Cancel')")],
    ['origins', goto('http://localhost:3000/a'), goto('http://localhost:4000/a')],
    ['network errors', goto('http://a.test/'), goto('http://a.test/', 'net::ERR_ABORTED')],
    ['plain messages', 'Error: status 404', 'Error: status 500'],
    ['values in plain messages', 'Error: API\nReceived: 404', 'Error: API\nReceived: 500'],
  ])('keeps different %s apart', (_, a, b) => {
    expect(errorPattern(a)).not.toBe(errorPattern(b));
  });

  it('does not take prose that mentions expected values for a value line', () => {
    expect(errorPattern('Expected 1 element, received 0')).toBe('Expected 1 element, received 0');
  });
});

describe('varyingParts', () => {
  const varying = (...errors: string[]) => {
    // Only errors of one group are compared.
    expect(new Set(errors.map(errorPattern)).size).toBe(1);
    return varyingParts(new Set(errors));
  };

  it.each([
    [
      'expected',
      toBe('Expected: "revision-1"\nReceived: "current"'),
      toBe('Expected: "revision-2"\nReceived: "current"'),
    ],
    [
      'received',
      toHaveText("locator('p')", 'Expected string: "bye"\nReceived string: "hello"'),
      toHaveText("locator('p')", 'Expected string: "bye"\nReceived string: "hi"'),
    ],
    [
      'received',
      'expect(received).not.toMatch(expected)\n\nExpected pattern: not /"/\nReceived string:      "a\\""',
      'expect(received).not.toMatch(expected)\n\nExpected pattern: not /"/\nReceived string:      "b\\""',
    ],
    [
      'received',
      'expect(received).toHaveProperty(path, value)\n\nExpected path: "p"\n\nExpected value: 1\nReceived value: 0',
      'expect(received).toHaveProperty(path, value)\n\nExpected path: "p"\nReceived path: []\n\nExpected value: 1\nReceived value: {}',
    ],
    [
      'received',
      'Error: expect(received).rejects.toThrow()\n\nResolved to value: 3',
      'Error: expect(received).rejects.toThrow()\n\nResolved to value: 4',
    ],
    [
      'received',
      toContain('Expected substring: "zz"\nReceived string:    "a\nError: one\nExpected: 1"'),
      toContain('Expected substring: "zz"\nReceived string:    "a\nError: one\nExpected: 2"'),
    ],
    [
      'diff',
      toBe('- Expected  - 1\n+ Received  + 1\n\n- a\n+ b'),
      toBe('- Expected  - 1\n+ Received  + 1\n\n- a\n+ c'),
    ],
    [
      'diff',
      toBe('- Expected  - 2\n+ Received  + 2\n\n- x\n- y\n+ a\n+ b'),
      toBe('- Expected  - 2\n+ Received  + 2\n\n- x\n- y\n+ a\r\n+ b'),
    ],
    [
      'received',
      toContain('Expected substring: "zz"\nReceived string:    "a\nb"'),
      toContain('Expected substring: "zz"\nReceived string:    "a\r\nb"'),
    ],
    [
      'callLog',
      click("locator('p')", '    - unexpected value "a\nb"\n'),
      click("locator('p')", '    - unexpected value "a\r\nb"\n'),
    ],
    ['urls', goto('http://a.test/x').split('\n')[0], goto('http://a.test/y').split('\n')[0]],
    [
      'callLog',
      click("locator('p')", '    - waiting for http://a.test/x\n'),
      click("locator('p')", '    - waiting for http://a.test/y\n'),
    ],
    ['callLog', click("locator('p')", '    - retrying\n'), click("locator('p')")],
    ['spacing', 'Error: a b', 'Error: a  b'],
    [
      'spacing',
      toBe('Expected: 1\nReceived: 2'),
      toBe('Expected: 1\nReceived: 2').replaceAll('\n', '\r\n'),
    ],
    ['spacing', toBe('Expected: 1\nReceived: 2'), toBe('Expected:   1\nReceived: 2\n')],
  ])('reports only %s', (part, a, b) => {
    expect(varying(a, b)).toEqual({ [part]: 2 });
  });

  it('counts the distinct values of each part', () => {
    const errors = Array.from({ length: 10 }, (_, i) =>
      toBe(`Expected: ${i}\nReceived: ${i % 2 === 0 ? '"even"' : '"odd"'}`)
    );
    expect(varying(...errors)).toEqual({ expected: 10, received: 2 });
  });

  it('counts a part that some errors leave out as another value', () => {
    expect(
      varying(
        toBe('Expected: "a"\nReceived: "b"'),
        toBe('- Expected  - 1\n+ Received  + 1\n\n- a\n+ b')
      )
    ).toEqual({ expected: 2, received: 2, diff: 2 });
  });

  const DIFF = '- Expected  - 2\n+ Received  + 2\n\n- x\n- y\n+ a\n+ b';
  const LOG = '    - retrying\n    - done';

  it.each([
    ['a space after a diff', 'diff', toBe(DIFF), toBe(`${DIFF} `)],
    ['a tab after a diff', 'diff', toBe(DIFF), toBe(`${DIFF}\t`)],
    ['a space before the next section', 'diff', toBe(`${DIFF}\n\n`), toBe(`${DIFF} \n\n`)],
    ['a carriage return after a diff', 'diff', toBe(DIFF), toBe(`${DIFF}\r`)],
    ['blank lines after a diff', 'spacing', toBe(DIFF), toBe(`${DIFF}\n \r\n`)],
    ['the line break before a diff', 'spacing', toBe(DIFF), toBe(`\r\n${DIFF}`)],
    [
      'the line break before a retry',
      'spacing',
      click("locator('p')", LOG),
      click("locator('p')", LOG).replace(`\n${LOG}`, `\r\n${LOG}`),
    ],
  ])('attributes %s to %s', (_, part, a, b) => {
    expect(varying(a, b)).toEqual({ [part]: 2 });
  });

  it('does not report a diff for the line break before it when another part varies', () => {
    const values = (expected: number, lineBreak: string) =>
      toBe(`Expected: ${expected}${lineBreak}${DIFF}`);
    expect(varying(values(1, '\n'), values(2, '\r\n'))).toEqual({ expected: 2 });
  });

  it('reports a space after a diff when another part varies', () => {
    expect(varying(toBe(`Expected: 1\n${DIFF}`), toBe(`Expected: 2\n${DIFF} `))).toEqual({
      expected: 2,
      diff: 2,
    });
  });

  it('reports line endings in one value when another value also differs', () => {
    expect(
      varying(
        toContain('Expected substring: "y"\nReceived string:    "a\nb"'),
        toContain('Expected substring: "z"\nReceived string:    "a\r\nb"')
      )
    ).toEqual({ expected: 2, received: 2 });
  });

  it('ignores label padding when a value differs', () => {
    expect(varying(toBe('Expected: 1\nReceived: 2'), toBe('Expected:  1\nReceived:  3'))).toEqual({
      received: 2,
    });
  });

  it.each([[[]], [['']], [['Error: a']]])('reports nothing for %j', (errors) => {
    expect(varyingParts(new Set(errors))).toBeUndefined();
  });
});
