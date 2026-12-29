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

/** Whether `text` opens a quoted string without closing it, or closes one opened earlier. */
function togglesString(text: string): boolean {
  return (text.replace(/\\./g, '').split('"').length - 1) % 2 === 1;
}

/**
 * The parts of an error that repeated failures share. Leaves out an assertion's expected
 * and received values, URL paths, and every call log entry after the first, which names the
 * locator or action; the later ones record retries. Everything else must match.
 */
export function errorPattern(error: string): string {
  const lines = error.split(/\r?\n/);
  // A custom message can contain anything, so all of it is kept. Errors that do not come
  // from an assertion have no values, but can have a call log.
  const assertionStart = lines.findIndex((line) => ASSERTION_START.test(line));
  const isAssertion = assertionStart !== -1;
  const kept = isAssertion ? lines.slice(0, assertionStart) : [];
  let value: 'none' | 'labeled' | 'diff' = 'none';
  // A string value can contain line breaks, so its lines can look like labels or sections.
  let inString = false;
  let inCallLog = false;
  for (const line of lines.slice(kept.length)) {
    if (inString) {
      inString = !togglesString(line);
      continue;
    }
    const label = isAssertion ? LABELED_VALUE.exec(line)?.[0] : undefined;
    if (label !== undefined) value = 'labeled';
    else if (isAssertion && DIFF_HEADER.test(line)) value = 'diff';
    else if (SECTION_START.test(line)) value = 'none';
    if (value !== 'none') {
      // Quotes in a regular expression do not delimit a string.
      const text = line.slice(label?.length ?? 0);
      inString = value === 'labeled' && !/^(?:not )?\//.test(text) && togglesString(text);
      continue;
    }
    kept.push(line);
    if (inCallLog) break;
    inCallLog = CALL_LOG.test(line);
  }
  // Playwright aligns labels, so spacing depends on which values are printed.
  return kept.join('\n').replace(URL_PATH, '$1').replace(/\s+/g, ' ').trim();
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
    const key = JSON.stringify([project, status, error === null ? null : errorPattern(error)]);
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
      exampleId: group.exampleId,
      withAdditionalErrors: group.withAdditionalErrors,
      additionalErrorId: group.additionalErrorId,
      missingFirstError: group.missingFirstError,
      missingFirstErrorId: group.missingFirstErrorId,
    }));
}
