import { describe, expect, it } from 'vitest';
import { CsvTooLargeError, indexedColumns, toCsv, type Cell } from '../src/csv.js';
import { physicalLines, readCsv } from './helpers/csv.js';

function cell(value: Cell) {
  return toCsv([{ name: 'v', value: (row: { v: Cell }) => row.v }], [{ v: value }]);
}

describe('toCsv', () => {
  it.each<[string, Cell, string]>([
    ['plain text', 'a b', 'a b'],
    ['a number', 0, '0'],
    ['a boolean', false, 'false'],
    ['an empty string', '', '\\e'],
    ['a newline', 'a\nb', 'a\\nb'],
    ['a carriage return', 'a\r\nb', 'a\\r\\nb'],
    ['a tab', 'a\tb', 'a\\tb'],
    ['a backslash', 'C:\\new', 'C:\\\\new'],
    ['a comma', 'a,b', '"a,b"'],
    ['a double quote', 'say "hi"', '"say ""hi"""'],
    ['outer whitespace', ' a ', '" a "'],
    ['an ANSI code', '\x1b[31mred', '\\u001b[31mred'],
    ['a line separator', 'a\u2028b', 'a\\u2028b'],
    ['non-ASCII text', 'zażółć 🎭', 'zażółć 🎭'],
  ])('encodes %s', (_, value, expected) => {
    expect(cell(value)).toBe(`v\n${expected}`);
  });

  it.each([
    'Expected: "a, b"\nReceived:\t\'c\'\r\n    at x.spec.ts:1:2',
    'literal \\n and \\\\ and \\u001b and \\e next to a real \n',
    '\\e',
    '\\',
    '"',
    '""',
    ',',
    '\n',
    '  indented\n\ttext  \n',
    '\u00a0nbsp\u00a0',
    '\ufeffbom',
    'null',
    '\0\x07\b\v\f\x1b[2K\x1c\x7f\x85\u2028\u2029',
    'emoji 👩‍💻, combining e\u0301, 漢字, עברית',
    'lone \ud83c surrogate \udfad',
    '',
  ])('round-trips %j on one physical line', (value) => {
    const csv = cell(value);
    expect(physicalLines(csv)).toHaveLength(2);
    expect(readCsv(csv).rows).toEqual([{ v: value }]);
  });

  it('round-trips every UTF-16 code unit in the Basic Multilingual Plane', () => {
    const all = Array.from({ length: 0x10000 }, (_, i) => `${String.fromCharCode(i)}|`).join('');
    expect(readCsv(cell(all)).rows[0].v === all).toBe(true);
  });

  it('leaves out columns without a value in any row, but keeps empty strings', () => {
    const rows = [
      { a: null, b: undefined, c: '', d: 1 },
      { d: null, e: 0 },
    ];
    const columns = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
      name,
      value: (row: Record<string, Cell>) => row[name],
    }));
    expect(toCsv(columns, rows)).toBe('c,d,e\n\\e,1,\n,,0');
  });

  it.each(['a\nb', 'a "b",\r\n\tC:\\new \\n\n', '\n', '', 'plain', '\x1b[31mred\n'])(
    'keeps only newlines unescaped in a multiline column: %j',
    (value) => {
      const csv = toCsv([{ name: 'v', value: () => value, multiline: true }], [{}]);
      expect(readCsv(csv, true).rows).toEqual([{ v: value }]);
      expect(csv.split('\n')).toHaveLength(1 + value.split('\n').length);
      expect(csv).not.toMatch(/[\r\t\x1b]/);
    }
  );

  it('writes first-row-only columns once', () => {
    const columns = [
      { name: 'total', value: () => 2, firstRowOnly: true },
      { name: 'id', value: (row: number) => row },
    ];
    expect(toCsv(columns, [7, 8])).toBe('total,id\n2,7\n,8');
  });

  it('refuses more than a million cells', () => {
    const columns = Array.from({ length: 1000 }, (_, i) => ({ name: `c${i}`, value: () => 1 }));
    expect(toCsv(columns, Array(1000).fill({})).split('\n')).toHaveLength(1001);
    expect(() => toCsv(columns, Array(1001).fill({}))).toThrow(CsvTooLargeError);
  });

  it('does not count columns without values towards the cell limit', () => {
    const columns = Array.from({ length: 2000 }, (_, i) => ({
      name: `c${i}`,
      value: () => (i % 2 === 0 ? 1 : null),
    }));
    const [header, ...records] = toCsv(columns, Array(1000).fill({})).split('\n');
    expect(header.split(',')).toHaveLength(1000);
    expect(records).toHaveLength(1000);
  });
});

describe('indexedColumns', () => {
  type Row = { items?: Array<{ a: string; b?: string }> };
  const csv = (rows: Row[]) =>
    toCsv(
      [
        { name: 'id', value: () => 'x' },
        ...indexedColumns(rows, (row) => row.items, { a: (item) => item.a, b: (item) => item.b }),
      ],
      rows
    );

  it('keeps the columns of one item together and pads shorter lists', () => {
    expect(
      csv([
        {
          items: [
            { a: '1', b: '2' },
            { a: '', b: '4' },
          ],
        },
        { items: [{ a: '3' }] },
        {},
      ])
    ).toBe(['id,a1,b1,a2,b2', 'x,1,2,\\e,4', 'x,3,,,', 'x,,,,'].join('\n'));
  });

  it('adds no columns when every list is empty', () => {
    expect(csv([{ items: [] }, {}])).toBe('id\nx\nx');
  });

  it('handles more rows than fit in an argument list', () => {
    const rows = Array.from({ length: 200_000 }, () => ({ items: [{ a: '1' }] }));
    expect(indexedColumns(rows, (row) => row.items, { a: (item) => item.a })).toHaveLength(1);
  });
});
