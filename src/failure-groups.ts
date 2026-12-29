import { resultErrorText, resultErrorTexts, type collectFailedSpecs } from './results.js';

// Starts an assertion's own text; a custom message comes before it. Older Playwright versions add the timeout.
const ASSERTION_START = /^(?:Error: )?(?:Timed out \d+ms waiting for )?expect\(\w+\)\.\w/;
// Values are printed as "Expected string: ..." lines or as a diff under a header such as
// "- Expected substring  -  3", whose labels and counts are padded to the same width.
const LABELED_VALUE = /^(?:(?:Expected|Received)(?: [a-z]+)*|(?:Resolved|Rejected) to value):\s*/;
const DIFF_HEADER = /^(?:- Expected|\+ Received)(?: [a-z]+)* +[-+] +\d+$/;
// Lines that can follow the values. Anything else may be the next line of a multiline value.
const SECTION_START =
  /^(?:(?:Locator|Timeout|Error|Call [Ll]og):|Received function did not throw$)/;
const CALL_LOG = /^Call [Ll]og:$/;
// A URL path can contain apostrophes, so one ends the URL only if another comes right before it.
const URL_PATH = /(\bhttps?:\/\/[^\s/?#"'`<>]+)(?:(?<='\1)[^\s"'`<>]*|[^\s"`<>]*)/g;

/** The parts of an error that grouping ignores, apart from spacing. */
const IGNORED_PARTS = ['expected', 'received', 'diff', 'urls', 'callLog'] as const;
type IgnoredPart = (typeof IGNORED_PARTS)[number];

/** Whether `text` opens a quoted string without closing it, or closes one opened earlier. */
function togglesString(text: string): boolean {
  return (text.replace(/\\./g, '').split('"').length - 1) % 2 === 1;
}

/**
 * Separates the `pattern` that repeated failures share from the parts that can differ between
 * them: an assertion's expected and received values, URL paths, and every call log entry after
 * the first, which names the locator or action; the later ones record retries. Everything else
 * must match. A part that the error does not have is empty.
 */
export function splitError(error: string): {
  pattern: string;
  ignored: Record<IgnoredPart, string>;
} {
  const lines = error.split(/\r?\n/);
  const breaks = error.match(/\r?\n/g) ?? [];
  // A custom message can contain anything, so all of it is kept. Errors that do not come
  // from an assertion have no values, but can have a call log.
  const assertionStart = lines.findIndex((line) => ASSERTION_START.test(line));
  const isAssertion = assertionStart !== -1;
  const kept = isAssertion ? lines.slice(0, assertionStart) : [];
  const parts: Record<IgnoredPart, string[]> = {
    expected: [],
    received: [],
    diff: [],
    urls: [],
    callLog: [],
  };
  /** Adds a line. Line breaks inside a part are kept, since a value can differ only in them. */
  const add = (name: IgnoredPart, text: string, lineBreak: string) => {
    if (parts[name].length > 0) parts[name].push(lineBreak + text);
    else if (text.trim() !== '') parts[name].push(text);
  };
  /** Blank lines after a value separate it from what follows. */
  const dropBlankEnd = (name: IgnoredPart) => {
    while (parts[name].at(-1)?.trim() === '') parts[name].pop();
  };
  // The value that the current line belongs to.
  let part: 'expected' | 'received' | 'diff' | undefined;
  // A string value can contain line breaks, so its lines can look like labels or sections.
  let inString = false;
  let inCallLog = false;
  for (const [index, line] of [...lines.entries()].slice(kept.length)) {
    if (part && inString) {
      add(part, line, breaks[index - 1]);
      inString = !togglesString(line);
      continue;
    }
    const label = isAssertion ? LABELED_VALUE.exec(line)?.[0] : undefined;
    if (label !== undefined) part = label.startsWith('Expected') ? 'expected' : 'received';
    else if (isAssertion && DIFF_HEADER.test(line)) part = 'diff';
    else if (SECTION_START.test(line)) part = undefined;
    if (part) {
      const text = line.slice(label?.length ?? 0);
      // Playwright aligns labels, so the spaces after one are not part of its value.
      if (label) {
        dropBlankEnd(part);
        add(part, label.trimEnd() + text, '\n');
      } else {
        add(part, text, breaks[index - 1]);
      }
      // Quotes in a regular expression do not delimit a string.
      inString = part !== 'diff' && !/^(?:not )?\//.test(text) && togglesString(text);
      continue;
    }
    kept.push(line);
    if (inCallLog) {
      lines.slice(index + 1).forEach((entry, i) => add('callLog', entry, breaks[index + i]));
      break;
    }
    inCallLog = CALL_LOG.test(line);
  }
  const pattern = kept
    .join('\n')
    .replace(URL_PATH, (url: string, origin: string) => {
      parts.urls.push(`${url.slice(origin.length)}\n`);
      return origin;
    })
    .replace(/\s+/g, ' ')
    .trim();
  const ignored = { expected: '', received: '', diff: '', urls: '', callLog: '' };
  for (const name of IGNORED_PARTS) {
    dropBlankEnd(name);
    ignored[name] = parts[name].join('');
  }
  return { pattern, ignored };
}

/**
 * How many distinct values each part has among `errors` with the same pattern, for the parts
 * that differ. Undefined when all errors are the same.
 */
export function varyingParts(
  errors: Set<string>
): Partial<Record<IgnoredPart | 'spacing', number>> | undefined {
  if (errors.size < 2) return undefined;
  const ignored = [...errors].map((error) => splitError(error).ignored);
  const varying = IGNORED_PARTS.map(
    (part) => [part, new Set(ignored.map((parts) => parts[part])).size] as const
  ).filter(([, count]) => count > 1);
  // Errors that differ in no other part can only differ in spacing or line order.
  return varying.length > 0 ? Object.fromEntries(varying) : { spacing: errors.size };
}

/**
 * One group per project, status and error pattern, largest first and otherwise in report
 * order. `error` is the complete first error of the group's first failure, `exampleId`.
 * `additionalErrorId` and `missingFirstErrorId` are the first failures their counters include.
 */
export function groupFailures(specs: ReturnType<typeof collectFailedSpecs>) {
  const groups = new Map<
    string,
    {
      count: number;
      project: string;
      status: string;
      error: string | null;
      errors: Set<string>;
      exampleId: string;
      withAdditionalErrors: number;
      additionalErrorId?: string;
      missingFirstError: number;
      missingFirstErrorId?: string;
    }
  >();
  for (const { id, project, last } of specs.flatMap(({ failures }) => failures)) {
    const status = last?.status ?? 'unknown';
    const error = resultErrorText(last);
    const key = JSON.stringify([
      project,
      status,
      error === null ? null : splitError(error).pattern,
    ]);
    let group = groups.get(key);
    if (!group) {
      group = {
        count: 0,
        project,
        status,
        error,
        errors: new Set(),
        exampleId: id,
        withAdditionalErrors: 0,
        missingFirstError: 0,
      };
      groups.set(key, group);
    }
    group.count++;
    if (error === null) {
      group.missingFirstError++;
      group.missingFirstErrorId ??= id;
    } else {
      group.errors.add(error);
    }
    if (resultErrorTexts(last).length > 1) {
      group.withAdditionalErrors++;
      group.additionalErrorId ??= id;
    }
  }
  return [...groups.values()]
    .sort((a, b) => b.count - a.count)
    .map((group, index) => ({
      groupId: `G${index + 1}`,
      count: group.count,
      project: group.project,
      status: group.status,
      error: group.error,
      distinctErrors: group.errors.size,
      varying: varyingParts(group.errors),
      exampleId: group.exampleId,
      withAdditionalErrors: group.withAdditionalErrors,
      additionalErrorId: group.additionalErrorId,
      missingFirstError: group.missingFirstError,
      missingFirstErrorId: group.missingFirstErrorId,
    }));
}
