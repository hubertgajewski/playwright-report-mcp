/**
 * A CSV reader written from the rules in the README, independent of src/csv.ts,
 * so that round-trip tests check what a consumer would implement.
 */

/** Everything Unicode-aware tools (e.g. Python's str.splitlines) treat as a line break. */
const LINE_BREAK = /\r\n|[\n\v\f\r\x1c-\x1e\x85\u2028\u2029]/;

export function physicalLines(csv: string): string[] {
  return csv.split(LINE_BREAK);
}

/** RFC 4180 parser: quoted cells, doubled quotes, and line breaks inside quotes. */
function parseCells(csv: string): string[][] {
  const records: string[][] = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (csv[i + 1] === '"') cell += csv[++i];
      else quoted = false;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === ',' || c === '\n') {
      records.at(-1)!.push(cell);
      cell = '';
      if (c === '\n') records.push([]);
    } else cell += c;
  }
  if (quoted) throw new Error('unterminated quoted cell');
  records.at(-1)!.push(cell);
  return records;
}

export function decodeCell(cell: string): string | null {
  if (cell === '') return null;
  if (cell === '\\e') return '';
  return cell.replace(/\\(?:u([0-9a-f]{4})|(.))/g, (escape, hex?: string, short?: string) => {
    if (hex) return String.fromCharCode(parseInt(hex, 16));
    const char = { n: '\n', r: '\r', t: '\t', '\\': '\\' }[short!];
    if (char === undefined) throw new Error(`unknown escape ${escape}`);
    return char;
  });
}

/** A column that is missing from the response reads as undefined. */
export type CsvRow = Record<string, string | null | undefined>;

/**
 * Parses and decodes a response, checking that it is rectangular, has no empty
 * columns, and is one line per record unless `multiline` is set.
 */
export function readCsv(csv: string, multiline = false): { header: string[]; rows: CsvRow[] } {
  const [header, ...records] = parseCells(csv);
  if (!multiline && physicalLines(csv).length !== records.length + 1) {
    throw new Error('a record spans several physical lines');
  }
  if (new Set(header).size !== header.length) throw new Error(`duplicate columns: ${header}`);
  const rows = records.map((record) => {
    if (record.length !== header.length) {
      throw new Error(`expected ${header.length} cells, got ${record.length}`);
    }
    return Object.fromEntries(record.map((cell, i) => [header[i], decodeCell(cell)]));
  });
  for (const name of header) {
    if (rows.length > 0 && rows.every((row) => row[name] === null)) {
      throw new Error(`column ${name} is empty in every row`);
    }
  }
  return { header, rows };
}

/** Collects numbered columns (`name1`, `name2`, ...) into a list. */
export function list(row: CsvRow, name: string): string[] {
  const values: string[] = [];
  for (let i = 1; typeof row[`${name}${i}`] === 'string'; i++) values.push(row[`${name}${i}`]!);
  return values;
}

export function number(value: string | null | undefined): number | null {
  return (value ?? null) === null ? null : Number(value);
}

export function boolean(value: string | null | undefined): boolean | null {
  return (value ?? null) === null ? null : value === 'true';
}
