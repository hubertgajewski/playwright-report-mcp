export type Cell = string | number | boolean | null | undefined;

export interface Column<Row> {
  name: string;
  value: (row: Row) => Cell;
  /** Written on the first row only, for values that describe the whole response. */
  firstRowOnly?: boolean;
  /** Keep newlines as they are, in a quoted cell, instead of escaping them. */
  multiline?: boolean;
}

// Control characters and Unicode line separators, any of which some reader treats
// as a line break, plus lone surrogates, which UTF-8 cannot encode.
const ESCAPED_CHARS = /[\\\p{Cc}\u2028\u2029\p{Cs}]/gu;
const SHORT_ESCAPES: Record<string, string> = {
  '\\': '\\\\',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
};

function escapeChar(char: string): string {
  return SHORT_ESCAPES[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

function formatCell(value: Cell, multiline = false): string {
  // An empty cell means "no value", so an empty string needs its own escape:
  // CSV parsers do not report whether an empty cell was quoted.
  if (value === null || value === undefined) return '';
  if (value === '') return '\\e';
  const text = String(value).replace(ESCAPED_CHARS, (char) =>
    multiline && char === '\n' ? char : escapeChar(char)
  );
  // Some parsers trim unquoted cells, so outer whitespace is quoted as well.
  return /[",\n]|^\s|\s$/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

// One very long list adds a column for each item to every row, so the output can
// grow far beyond the data. Real reports stay well below this.
const MAX_CELLS = 1_000_000;

export class CsvTooLargeError extends Error {
  constructor() {
    super(
      `The CSV response is too large (more than ${MAX_CELLS} cells). Pass format "json" instead.`
    );
  }
}

/**
 * Serialize rows as CSV with a header. A record is one line unless it has a
 * `multiline` column. Columns without a value in any row are left out.
 */
export function toCsv<Row>(columns: Array<Column<Row>>, rows: readonly Row[]): string {
  const used: Array<Column<Row>> = [];
  for (const column of columns) {
    if (rows.every((row) => (column.value(row) ?? null) === null)) continue;
    used.push(column);
    // Checked for each column, so an oversized response stops before scanning them all.
    if (rows.length * used.length > MAX_CELLS) throw new CsvTooLargeError();
  }
  return [
    used.map(({ name }) => name).join(','),
    ...rows.map((row, index) =>
      used
        .map(({ value, firstRowOnly, multiline }) =>
          firstRowOnly && index > 0 ? '' : formatCell(value(row), multiline)
        )
        .join(',')
    ),
  ].join('\n');
}

/**
 * Columns for a list-valued field, numbered from 1 up to the longest list. With
 * several `fields`, the columns of one item stay together: a1, b1, a2, b2.
 */
export function indexedColumns<Row, Item>(
  rows: readonly Row[],
  items: (row: Row) => readonly Item[] | undefined,
  fields: Record<string, (item: Item) => Cell>
): Array<Column<Row>> {
  const width = rows.reduce((max, row) => Math.max(max, items(row)?.length ?? 0), 0);
  return Array.from({ length: width }, (_, index) =>
    Object.entries(fields).map(([name, field]) => ({
      name: `${name}${index + 1}`,
      value: (row: Row) => {
        const list = items(row);
        return list && index < list.length ? field(list[index]) : null;
      },
    }))
  ).flat();
}
