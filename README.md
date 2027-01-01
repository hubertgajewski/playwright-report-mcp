# Playwright Report MCP

An MCP (Model Context Protocol) server for running Playwright tests and reading structured results, failed test details, and attachment content — designed for AI agents doing test failure analysis.

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![Node.js: 22+](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)

---

## Table of contents

- [What it is](#what-it-is)
- [What it is NOT](#what-it-is-not)
- [Why](#why)
- [Quick start](#quick-start)
- [Tools](#tools)
- [Attachments](#attachments)
- [Installation](#installation)
- [Configuration](#configuration)
- [Requirements](#requirements)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Cutting a release](#cutting-a-release)
- [Contributing](#contributing)
- [Release](#release)
- [License](#license)

---

## What it is

**Playwright Report MCP** gives an AI agent structured, token-efficient access to Playwright test outcomes. It runs your test suite, reads the JSON reporter output, and surfaces exactly what the agent needs: which tests failed, what the errors were, and the content of relevant attachments.

## What it is NOT

There are many Playwright MCP servers that control a browser — they navigate pages, click elements, fill forms, and take screenshots. Playwright Report MCP is not one of those.

|                          | Browser automation MCPs                                        | Playwright Report MCP             |
| ------------------------ | -------------------------------------------------------------- | --------------------------------- |
| Examples                 | `microsoft/playwright-mcp`, `executeautomation/mcp-playwright` | this project                      |
| Purpose                  | Let an AI agent drive a browser                                | Let an AI agent read test results |
| Runs tests               | No                                                             | Yes                               |
| Returns pass/fail        | No                                                             | Yes                               |
| Surfaces error messages  | No                                                             | Yes                               |
| Reads attachment content | No                                                             | Yes                               |

---

## Why

### The problem with existing approaches

**Default reporters (`list` / `dot`)** — Playwright's default reporters print human-readable output to stdout. Compact, but lossy: no attachment paths, no retry breakdown, no structured data.

**HTML reporter** (`report.html`) — A self-contained SPA bundle (typically 2–50 MB). Not machine-readable as text and exceeds any LLM context window.

**Reading `results.json` directly** — Works, but a full JSON report for even a small test suite is 10,000–20,000 tokens. For a failing test, most of that is passing test metadata you don't need.

### What Playwright Report MCP does instead

- Filters `results.json` to only failed tests
- Returns structured CSV or JSON the agent can act on immediately
- Exposes individual attachments by name so the agent fetches only what it needs
- Works on results produced by anyone — CI pipeline, a human, or the agent itself

### Token cost comparison (one failed test in a 20-test suite)

> Approximate input token counts based on **Claude tokenization** (~3–4 characters per token for mixed JSON/text content).

| What you need                         | Without MCP — approach                            | Tokens (no MCP) | With MCP — tool calls                    | Tokens (MCP)   | Savings     |
| ------------------------------------- | ------------------------------------------------- | --------------- | ---------------------------------------- | -------------- | ----------- |
| Error message only — live run         | `npx playwright test`, read stdout (`list`/`dot`) | ~500–1,200      | `run_tests` + `get_failed_tests`         | ~300–500       | ~2×         |
| Error message only — existing results | Read full `results.json`                          | ~12,500–23,000  | `get_failed_tests`                       | ~300–500       | **~25–45×** |
| + page state at failure               | + read `error-context` file                       | ~15,000–26,000  | + `get_test_attachment('error-context')` | ~2,800–3,500   | **~4–7×**   |
| + custom text attachments¹            | + read attachment files                           | ~16,200–28,500  | + `get_test_attachment` ×2               | ~3,300–5,500   | **~4–5×**   |
| + full page HTML snapshot²            | + read snapshot file                              | ~41,000–103,000 | + `get_test_attachment`                  | ~33,300–85,500 | ~1.2×       |

> ¹ **Custom text attachments** — e.g. AI diagnosis (~500–2,000 tokens) and console logs (~200–500 tokens) added via `testInfo.attach()` in your own fixtures.
>
> ² **Full page HTML snapshot** — a custom fixture that attaches the full rendered page HTML on failure. Large pages alone can reach 30,000–80,000 tokens and dominate cost regardless of whether MCP is used.

**Key observations:**

- For a live run, stdout (`list`/`dot`) is compact but gives the agent no path to attachment content — dead end for deeper analysis
- Reading `results.json` directly costs ~12,500–23,000 tokens even when only one test failed — most of it is passing test metadata the agent doesn't need
- The biggest MCP gains are in the middle rows: getting error messages + page state from existing results at **~4–45× lower token cost**
- Full page HTML snapshot dominates cost either way; skipping it in favour of `error-context` is the single largest optimisation available

### CI failure analysis

The primary use case: your CI pipeline runs the tests, the agent picks up the results after the fact and diagnoses failures. `get_failed_tests` reads `results.json` regardless of who triggered the run. No re-run needed.

---

## Quick start

**1. Install via npx (recommended)**

No clone or build step needed — npx downloads and runs the server automatically:

```json
{
  "mcpServers": {
    "playwright-report-mcp": {
      "command": "npx",
      "args": ["-y", "playwright-report-mcp"],
      "type": "stdio"
    }
  }
}
```

Or build from source:

```bash
git clone https://github.com/hubertgajewski/playwright-report-mcp.git
cd playwright-report-mcp
npm install && npm run build
```

**2. Add the JSON reporter to your Playwright project**

```ts
// playwright.config.ts
reporter: [
  ['json', { outputFile: 'test-results/results.json' }],
  ['html'], // keep any existing reporters
],
```

**3. Register in `.mcp.json`**

```json
{
  "mcpServers": {
    "playwright-report-mcp": {
      "command": "npx",
      "args": ["-y", "playwright-report-mcp"],
      "type": "stdio"
    }
  }
}
```

**4. Ask your AI agent**

> Run the Playwright tests and tell me what failed.

---

## Compatibility

Tested with **Claude Code (CLI)**. Should work with any MCP-compatible client that supports stdio transport, including Claude Desktop, Cursor, Cline, Windsurf, and Continue.dev — but these have not been verified.

The stdio server supports both MCP protocol eras from one entrypoint:

- **Modern:** protocol revision `2026-07-28`, selected by clients using version negotiation (for example, `versionNegotiation: { mode: "auto" }`).
- **Legacy:** supported 2025-era revisions, selected by clients that use the traditional `initialize` handshake. This remains the default behavior in the MCP client SDK.

The opening exchange pins one era for the connection lifetime. A client that pins an unsupported revision receives an explicit negotiation error; the server does not silently switch it to another era.

---

## Tools

The project-scoped tools accept an optional `workingDirectory` parameter — see [Multi-worktree support](#multi-worktree-support). `get_run_status` can use either a `runId` from `run_tests` with `wait: false`, or a `workingDirectory` lookup for the latest tracked run.

### Response formatting

Every tool returns CSV by default. Pass `"format": "json"` for nested JSON, which is compact unless `"pretty": true` adds two-space indentation. Both formats carry the same data at every detail level. `pretty` has no effect on CSV. An unsupported `format` or a non-boolean `pretty` is rejected before the tool runs. Error responses are plain `ERROR: ...` text in either format.

#### CSV rules

The first line is the header. Every other line is one complete record, so a response can be read line by line. The one exception is `get_test_attachment`: it returns a single record, whose `content` keeps its line breaks inside a quoted cell. Cells are quoted as in [RFC 4180](https://www.rfc-editor.org/rfc/rfc4180). After parsing the CSV, decode each cell as follows.

| Cell                | Meaning                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| empty               | No value: `null` or absent in JSON, a list with fewer items than the header has columns for, or a whole-response value after the first row |
| `\e` (whole cell)   | Empty string                                                                                                                               |
| `\n`, `\r`, `\t`    | Newline, carriage return, tab                                                                                                              |
| `\\`                | Backslash, so a literal `\n` in the original text is written as `\\n`                                                                      |
| `\u` + 4 hex digits | Any other control character (e.g. `\u001b` in ANSI codes), Unicode line separator, or lone surrogate                                       |

Decode the escapes in one left-to-right pass, not one replacement after another. The same rules apply to attachment `content`, except that its newlines are not escaped.

#### CSV columns

Lists become numbered columns, as many as the longest list in the response needs: `error1`, `error2`, and so on. Columns without a value in any record are left out, so a missing column means the same as an empty cell. Read columns by name, since they vary between responses. The table lists all possible columns in order. A response with more than a million cells (rows × columns) returns an error that asks for `"format": "json"` instead.

| Tool and detail                                      | One row per               | Columns                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run_tests` `summary`                                | run                       | `exitCode`, `expected`, `unexpected`, `flaky`, `skipped`, `runDuration`                                                                                                                                                                                                                         |
| `run_tests` `failures`                               | unexpected or flaky test  | `summary` columns, `title`, `file`, `line`, `project`, `status`, `retries`, `error`                                                                                                                                                                                                             |
| `run_tests` `full`                                   | test and project          | `summary` columns, `title`, `file`, `ok`, `project`, `status`, `duration`, `error1`…                                                                                                                                                                                                            |
| `get_run_status`, background `run_tests`: `progress` | run                       | `runId`, `state`, `elapsedMs`, `current`, `total`, `exitCode`, `signal`, `error`, `expected`, `unexpected`, `flaky`, `skipped`, `runDuration`                                                                                                                                                   |
| `get_run_status`, background `run_tests`: `full`     | run                       | `progress` columns, `tracking`, `pid`, `startedAt`, `completedAt`, `timeoutMs`, `executable`, `arg1`…, `cwd`, `envKey1`…, `resultsPath`, `resultsExists`, `resultsMtimeMs`, `resultsSize`, `resultsUpdatedAfterStart`                                                                           |
| `get_failed_tests` `brief`                           | affected test and project | `failedCount`, `total`, `offset`, `limit`, `nextOffset`, `id`, `title`, `file`, `project`, `status`, `error`, `attachment1`…                                                                                                                                                                    |
| `get_failed_tests` `full`                            | affected test and project | `failedCount`, `total`, `offset`, `limit`, `nextOffset`, `id`, `title`, `file`, `project`, `status`, `error1`…, `attachment1`, `attachmentPath1`…                                                                                                                                               |
| `get_failed_tests` `groups`                          | group of similar failures | `failedCount`, `groupId`, `count`, `project`, `status`, `error`, `distinctErrors`, `varyingExpected`, `varyingReceived`, `varyingDiff`, `varyingUrls`, `varyingCallLog`, `varyingSpacing`, `exampleId`, `withAdditionalErrors`, `additionalErrorId`, `missingFirstError`, `missingFirstErrorId` |
| `get_test_attachment`                                | attachment                | `testTitle`, `project`, `file`, `attachmentName`, `content`                                                                                                                                                                                                                                     |
| `list_tests` `summary`                               | project and spec file     | `count`, `logicalTestCount`, `fileCount`, `project`, `file`, `tests`                                                                                                                                                                                                                            |
| `list_tests` `brief`                                 | test                      | `count`, `title`, `file`, `suite1`…, `tag1`…                                                                                                                                                                                                                                                    |
| `list_tests` `full`                                  | test and project          | `count`, `logicalTestCount`, `fileCount`, `project`, `file`, `line`, `column`, `specFile`, `title`, `suite1`…, `tag1`…                                                                                                                                                                          |

- `expected`, `unexpected`, `flaky`, `skipped`, and `runDuration` are the JSON `stats` (`runDuration` is `stats.duration`).
- `exitCode`, the stats, `failedCount`, `total`, `offset`, `limit`, `nextOffset`, `count`, `logicalTestCount`, and `fileCount` describe the whole response. They are filled on the first row only and empty on the rows after it. The exception is `count` in `get_failed_tests` `groups`, which belongs to each group. When nothing matches, the response has only these columns and one row.
- `list_tests` `summary` has no `project` column when none of the listed projects has a name. In JSON, `project` is then an empty string.
- In `run_tests` `failures`, a flaky test has the status `flaky` and a `retries` count.
- `get_failed_tests` and `run_tests` `full` add a `testIndex` column before `title` when different tests share a title and file. Rows with the same index are the same test in different projects.
- `get_failed_tests` has an `id` column only with `includeIds` or `failureId`. See [Selecting one failure](#selecting-one-failure).
- `get_failed_tests` has `total`, `offset`, `limit`, and `nextOffset` columns only with `offset` or `limit`. No `nextOffset` means there are no more pages. `testIndex` numbers tests within one page. See [Reading failures in pages](#reading-failures-in-pages).

`get_failed_tests` in two projects, with a multiline error:

```csv
failedCount,title,file,project,status,error,attachment1
2,Login test,login.spec.ts,chromium,failed,"Expected: ""ok""\nReceived: ""denied""",screenshot
,Login test,login.spec.ts,firefox,failed,Invalid credentials,screenshot
,Cart test,cart.spec.ts,chromium,timedOut,Timeout exceeded,screenshot
```

`get_failed_tests` when nothing failed:

```csv
failedCount
0
```

`get_run_status` before the first test starts:

```csv
runId,state,elapsedMs
run-example,running,3
```

`get_test_attachment`:

```csv
testTitle,project,file,attachmentName,content
Login test,chromium,login.spec.ts,error-context,"- heading ""Sign in""
- alert: Invalid credentials"
```

#### Migrating from JSON

> **Breaking change (3.x → next):** Responses are CSV by default. A client that parses responses as JSON must pass `"format": "json"` to every call, which returns the JSON described below for each tool.

#### Response size

Change in response tokens for CSV compared with compact JSON (`o200k_base`, response text only). Each row was measured on its own set of responses, so the rows cannot be added up or averaged.

| Response                    | Change |
| --------------------------- | -----: |
| `list_tests`                | −24.4% |
| `run_tests` `failures`      | −12.4% |
| `run_tests` `full`          | −14.1% |
| `get_run_status` `progress` | −36.6% |
| `get_run_status` `full`     | −26.8% |
| `get_failed_tests` `brief`  | −22.1% |
| `get_failed_tests` `full`   |  −6.1% |
| `get_test_attachment`       |  −7.9% |

For JSON responses, leaving out the indentation reduced response tokens as follows (`o200k_base`, response text only).

| Tool                        | Calls | Pretty tokens | Compact tokens | Reduction |
| --------------------------- | ----: | ------------: | -------------: | --------: |
| `list_tests`                |     7 |        28,192 |         19,216 |    31.84% |
| `get_run_status`            |    48 |        12,794 |          9,153 |    28.46% |
| `get_failed_tests`          |    58 |       798,440 |        696,886 |    12.72% |
| `get_test_attachment`       |    19 |        62,687 |         62,515 |     0.27% |
| `run_tests` (`wait: false`) |     4 |         1,110 |            819 |    26.22% |

### `run_tests`

Runs the Playwright test suite and returns structured pass/fail results.

| Input              | Type               | Description                                                                                                                                                                                                                                                                                                                        |
| ------------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workingDirectory` | string (optional)  | Playwright project directory. Absolute or relative to the MCP server launch directory. Defaults to `"."`. Must be under `PW_ALLOWED_DIRS` — see [Multi-worktree support](#multi-worktree-support).                                                                                                                                 |
| `spec`             | string (optional)  | Spec file path relative to the project directory, e.g. `tests/login.spec.ts`. Must stay within the project directory.                                                                                                                                                                                                              |
| `browser`          | enum (optional)    | `Chromium`, `Firefox`, `Webkit`, `Mobile Chrome`, `Mobile Safari`                                                                                                                                                                                                                                                                  |
| `tag`              | string (optional)  | Tag filter, e.g. `@smoke`                                                                                                                                                                                                                                                                                                          |
| `timeout`          | integer (optional) | Timeout in milliseconds for the whole test run. Defaults to `300000` (5 min). Use a larger value for long suites or a smaller one to fail fast. When the run is killed by this timeout, the tool returns an explicit error rather than a generic non-zero exit. See [Timeouts](#timeouts).                                         |
| `wait`             | boolean (optional) | Wait for completion before returning. Defaults to `true`. Set to `false` to start a background run and poll it with `get_run_status`.                                                                                                                                                                                              |
| `updateSnapshots`  | enum (optional)    | Update snapshot baselines. One of `all`, `changed`, `missing`, `none`. Playwright's default is `missing`; `changed` updates differing + missing. Omit to leave existing baselines alone.                                                                                                                                           |
| `headed`           | boolean (optional) | Run with a visible browser window. Omitting or setting `false` leaves `playwright.config.ts` intact — Playwright has no `--no-headed` flag, so `false` does not force headless when the config sets headed.                                                                                                                        |
| `workers`          | integer (optional) | Number of parallel workers. Positive integer only; the `"50%"` string form is not yet supported.                                                                                                                                                                                                                                   |
| `retries`          | integer (optional) | Maximum retry count for flaky tests. `0` explicitly disables retries; omit to use the project's config.                                                                                                                                                                                                                            |
| `maxFailures`      | integer (optional) | Stop the run after this many failures. Positive integer.                                                                                                                                                                                                                                                                           |
| `env`              | object (optional)  | String-to-string map merged onto the Playwright child environment. Each key must be listed in `PW_ALLOWED_ENV`. Dangerous and secret names are always rejected. See [Environment overrides](#environment-overrides).                                                                                                               |
| `trace`            | enum (optional)    | Force Playwright tracing mode, overriding `playwright.config.ts`. One of `on`, `off`, `on-first-retry`, `on-all-retries`, `retain-on-failure`, `retain-on-first-failure`, `retain-on-failure-and-retries`.                                                                                                                         |
| `detail`           | enum (optional)    | Response detail. Foreground: `summary`, `failures` (default), or `full` — see [Response detail](#response-detail). Background (`wait: false`): `progress` (default) or `full` — see [Background launch](#background-launch). `progress` is rejected for foreground runs; `summary` and `failures` are ignored for background runs. |
| `format`           | enum (optional)    | `csv` (default) or `json`. See [Response formatting](#response-formatting).                                                                                                                                                                                                                                                        |
| `pretty`           | boolean (optional) | Indent a JSON response with two spaces. Defaults to `false`. Has no effect on CSV.                                                                                                                                                                                                                                                 |

Returns: exit code, run stats, and the individual results selected by `detail`. The tables and examples below describe the JSON structure; see [CSV columns](#csv-columns) for the default format.

#### Response detail

`failures` selects tests by Playwright's own test outcome (`expected`, `unexpected`, `flaky`, `skipped`), so an expected failure (`test.fail()`) is not reported as a failure, an unexpected pass is, and a test that passes on retry is listed as flaky. Each entry's `file` and `line` are the test's own declaration. `full` lists the final attempt for every test and project. In `failures`, `error` is the final attempt's first error: the thrown `Error`'s message or, when a test throws something that is not an `Error` (e.g. `throw 'boom'`), Playwright's string rendering of that value; it is `null` when the attempt has neither. In `full`, `errors` lists every error of the final attempt instead (see [Full-detail errors](#full-detail-errors)). Errors never contain ANSI formatting, at any detail level or in either format. `stats` contains Playwright's `expected`, `unexpected`, `flaky` (when reported), `skipped`, and `duration` counts; other report statistics fields are not included.

| `detail`             | Response                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `summary`            | `exitCode` and `stats` only.                                                                                                                                                                                                                                                                                                                                                    |
| `failures` (default) | `exitCode`, `stats`, and `failures`: one entry per unexpected test and project with `title`, `file`, `line`, `project`, the final attempt `status`, and its full `error` message (`null` when there is none, e.g. an unexpected pass). `failures` is `[]` when nothing was unexpected. Adds `flaky` (with `retries`) only when a test recovered on retry. Nothing is truncated. |
| `full`               | `exitCode`, `stats`, and `tests` with every spec and its per-project `status`, `duration`, and `errors` (every error of the final attempt).                                                                                                                                                                                                                                     |

```json
{
  "exitCode": 1,
  "stats": { "expected": 257, "unexpected": 1, "flaky": 1, "skipped": 17, "duration": 338089 },
  "failures": [
    {
      "title": "hydrates the homepage without errors",
      "file": "landing-rendering.spec.ts",
      "line": 29,
      "project": "chromium",
      "status": "failed",
      "error": "Expected 1 element, received 0"
    }
  ],
  "flaky": [
    {
      "title": "loads the cart",
      "file": "cart.spec.ts",
      "line": 12,
      "project": "chromium",
      "retries": 1
    }
  ]
}
```

The example shows `"format": "json"` and `"pretty": true`. For attachment paths, call `get_failed_tests` with `"detail": "full"`.

> **Breaking change (3.x → next):** Foreground `run_tests` now returns `failures` instead of a `tests` array by default. Background `run_tests` (`wait: false`) and `get_run_status` return only progress fields (see [Status detail](#status-detail)). `get_failed_tests` omits attachment paths by default. Both tools strip ANSI formatting from test errors at every detail level. All tools return CSV. For the closest 3.x output, pass `{ "detail": "full", "format": "json", "pretty": true }` to `run_tests` (foreground or background), `get_failed_tests`, or `get_run_status`, and `{ "format": "json", "pretty": true }` to the others. Full-detail `run_tests` results and `get_failed_tests` failures still differ from 3.x: errors are plain text, and `errors` replaces `error` (see [Full-detail errors](#full-detail-errors)).

#### Full-detail errors

Playwright can record several errors for one attempt, such as a test timeout followed by the locator action it interrupted, or one entry per failed `expect.soft` assertion. Full-detail `run_tests` results and `get_failed_tests` failures return all of them in an `errors` array, in Playwright's order, without ANSI formatting and untruncated. Each entry is the message from the report's `errors` list, which can include Playwright's code frame and stack. Messages from that list take precedence. Only when it is missing or has no messages does the array hold the singular error message or thrown value instead. An attempt without errors returns `[]`. Errors from earlier retry attempts are not included.

The default `failures` detail of `run_tests` and the `brief` detail of `get_failed_tests` are unchanged and still return one `error`.

In CSV, the entries are the columns `error1`, `error2`, and so on.

Before (3.x), a `run_tests` JSON result with `"detail": "full"`:

```json
{
  "project": "chromium",
  "status": "timedOut",
  "duration": 30012,
  "error": "Test timeout of 30000ms exceeded."
}
```

After:

```json
{
  "project": "chromium",
  "status": "timedOut",
  "duration": 30012,
  "errors": [
    "Test timeout of 30000ms exceeded.",
    "Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByRole('button', { name: 'Reset editor settings' })\n..."
  ]
}
```

`get_failed_tests` failures with `"detail": "full"` change the same way. To migrate, read `errors` where you read `error`. An empty array means no error was recorded, but `errors` can be non-empty where 3.x returned `"error": null`, because messages in the report's `errors` list are used even when the singular error has none. Entries can include a code frame and stack, so do not compare `errors[0]` with the 3.x `error` text. To keep a single error, use the default detail instead.

#### Timeouts

When a run exceeds its `timeout`, the server stops Playwright together with its test workers, browsers, and `webServer`. On macOS and Linux, Playwright first gets 3 seconds to shut down by itself, as with Ctrl+C. It can then write its reports, in which the tests that did not run count as skipped. On Windows, it is stopped immediately.

The server stops active runs in the same way when it closes, for example because you quit the MCP client. Playwright then gets 1 second instead of 3. If the server itself is killed, its runs continue.

#### Cancelled calls

When you cancel a `run_tests` or `list_tests` call, the server stops Playwright in the same way as after a timeout. If the call is still waiting for another one, its tests never start. Background runs continue.

Some MCP clients cancel a call by themselves when it takes too long. For test runs that can exceed the limit of your client, set `wait` to `false`.

#### Simultaneous runs

The server never runs the tests of one `workingDirectory` twice at the same time:

| Active run | You start  | Result                                               |
| ---------- | ---------- | ---------------------------------------------------- |
| Foreground | Foreground | The second run waits for the first one to finish.    |
| Foreground | Background | An error. Start the run again after the first one.   |
| Background | Either     | An error with the `runId` of the active run to poll. |

Foreground `run_tests` and `list_tests` calls run one at a time, also across directories. A waiting call is checked, and its `timeout` starts, when its turn comes. Background runs and `get_run_status` do not wait for them.

#### Background launch

When `wait` is `false`, returns immediately with the same fields as a `get_run_status` poll of the new run at the same `detail` (see [Status detail](#status-detail)). The default `progress` response contains `runId`, `state`, `elapsedMs`, `progress`, `exitCode`, `error`, and `stats`, plus `signal` only when set. As JSON:

```json
{
  "runId": "run-example",
  "state": "running",
  "elapsedMs": 3,
  "progress": { "current": null, "total": null },
  "exitCode": null,
  "error": null,
  "stats": null
}
```

Pass `"detail": "full"` for process metadata, timestamps, `timeoutMs`, `command`, `envKeys`, and `results.json` status, or call `get_run_status` with `"detail": "full"` at any time. A launch that cannot start (invalid input, an active run in the same directory, or the active-run limit) returns the same `ERROR: ...` text for every `detail`.

Tokens per background launch response (`o200k_base`):

| Response                 | Tokens | Reduction |
| ------------------------ | -----: | --------: |
| Compact JSON, `full`     |    202 |         — |
| Compact JSON, `progress` |     60 |     70.3% |

Poll `get_run_status` with that `runId` until `state` is `completed`, `failed`, or `timedOut`. Polls exclude raw stdout and stderr. The server allows one active run per working directory (see [Simultaneous runs](#simultaneous-runs)), caps active tracked runs globally, and keeps a bounded history of recent terminal runs, so very old `runId` values can expire.

### `get_run_status`

Returns the current status for a non-blocking run started by `run_tests` with `wait: false`.

| Input              | Type               | Description                                                                                                                                                        |
| ------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `runId`            | string (optional)  | Run identifier returned by `run_tests wait=false`. When present, this selects a specific tracked run.                                                              |
| `workingDirectory` | string (optional)  | When `runId` is omitted, returns the latest tracked run for that directory, or `idle` if no match. When supplied with `runId`, it must match that run's directory. |
| `detail`           | enum (optional)    | `progress` (default) or `full`. See [Status detail](#status-detail).                                                                                               |
| `format`           | enum (optional)    | `csv` (default) or `json`. See [Response formatting](#response-formatting).                                                                                        |
| `pretty`           | boolean (optional) | Indent a JSON response with two spaces. Defaults to `false`. Has no effect on CSV.                                                                                 |

If both fields are omitted, `workingDirectory` defaults to `"."`. If no run is tracked for the resolved directory, the tool returns `state: "idle"` plus last parsed stats when readable; `detail: "full"` adds `results.json` metadata. It does not process-scan for external `npx playwright test` commands that were not started through this MCP server.

#### Status detail

| `detail`             | Response                                                                                                                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `progress` (default) | `runId`, `state`, `elapsedMs`, `progress: { current, total }`, `exitCode`, `error`, and `stats`. `signal` appears only when set. `stats` is `null` until `results.json` is updated after the run starts.                                |
| `full`               | The 3.x response. Adds `tracking`, `pid`, `startedAt`, `completedAt`, `timeoutMs`, `command` (`executable`, `args`, `cwd`), `envKeys` (override names only, never values), and `resultsFile` (path, existence, mtime, size, freshness). |

Tokens per running poll (median, `o200k_base`):

| Response                 | Median tokens per running poll | Reduction |
| ------------------------ | -----------------------------: | --------: |
| Pretty JSON, full (3.x)  |                            277 |         — |
| Compact JSON, `full`     |                            203 |     26.7% |
| Compact JSON, `progress` |                             60 |     78.3% |

Live progress works with `line`, `list`, `dot`, JSON alone, and combinations such as `list` + `json`. Background runs add a reporter alongside your configured reporters without changing your configuration or report files.

- Both counts are `null` until Playwright reports the selected suite.
- `total` is the number of selected tests. `current` counts tests that have started, once per test across workers and retries. The last test can still be running when the counts match. Use `state` to check for completion.
- When a fresh final JSON report is available, both counts equal the sum of passed, failed, skipped, and flaky tests. A `timedOut` run keeps its last live counts.

If your environment already sets `PW_TEST_REPORTER` or Playwright lacks that hook, the server falls back to `line` output when available. That fallback can count retry attempts.

### `get_failed_tests`

Reads failed tests from the existing `results.json` without re-running tests.

| Input              | Type               | Description                                                                                                                                                                                                                                                              |
| ------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `workingDirectory` | string (optional)  | See [Multi-worktree support](#multi-worktree-support). Defaults to `"."`.                                                                                                                                                                                                |
| `detail`           | enum (optional)    | `brief` (default) returns the first error and omits attachment paths. `full` returns every error in `errors` and includes available paths. `groups` summarizes similar failures; see [Grouping similar failures](#grouping-similar-failures). Errors have no ANSI codes. |
| `includeIds`       | boolean (optional) | Add an `id` to each failure. Defaults to `false`. Has no effect on `groups`.                                                                                                                                                                                             |
| `failureId`        | string (optional)  | Return only the failure with this `id`. Cannot be combined with `groups`. See [Selecting one failure](#selecting-one-failure).                                                                                                                                           |
| `offset`           | integer (optional) | Number of specs to skip. Defaults to `0`. Cannot be combined with `groups`. See [Reading failures in pages](#reading-failures-in-pages).                                                                                                                                 |
| `limit`            | integer (optional) | Maximum number of specs to return, at least `1`. Without it, all remaining specs are returned. Cannot be combined with `groups`.                                                                                                                                         |
| `format`           | enum (optional)    | `csv` (default) or `json`. See [Response formatting](#response-formatting).                                                                                                                                                                                              |
| `pretty`           | boolean (optional) | Indent a JSON response with two spaces. Defaults to `false`. Has no effect on CSV.                                                                                                                                                                                       |

Returns specs with unexpected outcomes. `failedCount` counts specs, not projects or retry attempts. Each spec lists only projects whose Playwright outcome is `unexpected`, including unexpected passes; expected failures, skipped tests, and flaky retries are excluded. The status is the final attempt status, or `unknown` when there are no attempts. As with `run_tests`, the brief `error` falls back to the thrown value when a test throws something that is not an `Error`, and is `null` when there is neither. Full detail returns `errors` instead (see [Full-detail errors](#full-detail-errors)).

#### Grouping similar failures

When many tests fail, start with `"detail": "groups"` to see which errors repeat. With `"format": "json"` and `"pretty": true`:

```json
{
  "failedCount": 130,
  "groups": [
    {
      "groupId": "G1",
      "count": 129,
      "project": "chromium",
      "status": "failed",
      "error": "Error: Shared release\n\nexpect(received).toBe(expected) // Object.is equality\n\nExpected: \"current\"\nReceived: \"previous\"",
      "distinctErrors": 1,
      "exampleId": "F1-3fa9c1d2",
      "withAdditionalErrors": 1,
      "additionalErrorId": "F84-3fa9c1d2",
      "missingFirstError": 0
    },
    {
      "groupId": "G2",
      "count": 1,
      "project": "chromium",
      "status": "timedOut",
      "error": "Test timeout of 90000ms exceeded.",
      "distinctErrors": 1,
      "exampleId": "F29-3fa9c1d2",
      "withAdditionalErrors": 0,
      "missingFirstError": 0
    }
  ]
}
```

Failures are in the same group when they have the same project, status, and first error, ignoring:

- expected and received values of `expect` assertions, including diffs
- paths, queries, and fragments of `http` and `https` URLs
- call log entries after the first
- differences in spacing

Anything else, such as another locator, matcher, or assertion message, starts a new group.

- `count`: failures in the group, one per test and project. The counts can add up to more than `failedCount`, which counts a test once even if it fails in several projects.
- `distinctErrors` counts unique first error messages, including the parts ignored when grouping. It is `0` when there is no message, as with an unexpected pass. With `count: 36` and `distinctErrors: 1`, all 36 outcomes share the same first message. Additional errors are excluded; `withAdditionalErrors` counts the failures that have them.
- `varying` shows which of the ignored parts differ, with the number of distinct values of each. See [Values that differ within a group](#values-that-differ-within-a-group).
- `error` shows the first error of the example failure.
- `exampleId`: the ID of that failure. Pass it as `failureId` with `"detail": "full"` for all its errors and attachments.
- `withAdditionalErrors`: failures with more than one error in the final attempt. `additionalErrorId` is the ID of the first one.
- `missingFirstError`: failures without a first error, as with an unexpected pass. An empty message is not missing. `missingFirstErrorId` is the ID of the first one.

A failure can count towards both. Each ID is present only when its counter is above `0`, and works as a `failureId`. It identifies one failure, so when the counter is higher, the others can have different errors.

Groups are listed from largest to smallest. `groupId` only numbers them within the response.

A group is not a diagnosis: similar errors can have different causes. Only the error text is compared, so an unusual custom message can split one problem into several groups or merge different ones. For example, all test timeouts of the same length are grouped, whatever they were waiting for, and so are unrelated `toBe` assertions without a custom message.

| CSV response (`o200k_base`)          | `brief` tokens | `groups` tokens | Reduction |
| ------------------------------------ | -------------: | --------------: | --------: |
| 129 failures, 127 with one error     |          8,425 |             289 |     96.6% |
| 258 failures, each with other values |         18,058 |              76 |     99.6% |
| 8 unrelated failures                 |          1,128 |           1,006 |     10.8% |

These figures leave out `varying` and the counts and IDs of additional and missing errors. Their cost grows with the number of groups, varying parts, and IDs, and is higher in JSON.

##### Values that differ within a group

`varying` is present when `distinctErrors` exceeds `1`. For example, 258 failures that each expect another revision, but all receive the same value, have:

```json
{ "count": 258, "distinctErrors": 258, "varying": { "expected": 258 } }
```

A part that is not listed is the same in every failure, except that `spacing` is listed only when no other part differs. You do not need the full list to confirm that the rest of the messages match. To see the values themselves, use a [brief page](#reading-failures-in-pages).

| Part       | CSV column        | What differs                                                             |
| ---------- | ----------------- | ------------------------------------------------------------------------ |
| `expected` | `varyingExpected` | values on `Expected` lines                                               |
| `received` | `varyingReceived` | values on `Received`, `Resolved to value`, and `Rejected to value` lines |
| `diff`     | `varyingDiff`     | expected and received values printed as a diff                           |
| `urls`     | `varyingUrls`     | URL paths, queries, and fragments outside the other parts                |
| `callLog`  | `varyingCallLog`  | call log entries after the first                                         |
| `spacing`  | `varyingSpacing`  | only spacing or the order of lines                                       |

If only some of the messages have a part, its absence counts as one more value. The parts are read from the message text, so a difference in an unusual message can be listed under the wrong part.

#### Selecting one failure

If a group already gives you an `exampleId`, pass it directly as `failureId`. For example, to inspect the timeout in the second group above, request `{ "detail": "full", "failureId": "F29-3fa9c1d2" }`. To see the additional error hidden among the 129 failures of the first group, use its `additionalErrorId`, `F84-3fa9c1d2`. Stop when the evidence answers your question. Without a failure ID or pagination, a full request returns every failure.

If you need to choose a test by title or compare differing values, request a [brief page](#reading-failures-in-pages) with IDs, such as `{ "includeIds": true, "limit": 5 }`. Follow `nextOffset` only if you need more results. The `spec` filter is unavailable on `get_failed_tests`.

1. For a small report with two failed specs, `{ "includeIds": true }` adds an `id` to each project outcome:

   ```csv
   failedCount,id,title,file,project,status,error,attachment1
   2,F1-3fa9c1d2,Login test,login.spec.ts,chromium,failed,"Expected: ""ok""\nReceived: ""denied""",screenshot
   ,F2-3fa9c1d2,Login test,login.spec.ts,firefox,failed,Invalid credentials,screenshot
   ,F3-3fa9c1d2,Cart test,cart.spec.ts,chromium,timedOut,Timeout exceeded,screenshot
   ```

2. `{ "failureId": "F3-3fa9c1d2", "detail": "full", "format": "json", "pretty": true }` returns only that failure:

   ```json
   {
     "failedCount": 2,
     "tests": [
       {
         "title": "Cart test",
         "file": "cart.spec.ts",
         "failures": [
           {
             "id": "F3-3fa9c1d2",
             "project": "chromium",
             "status": "timedOut",
             "errors": ["Timeout exceeded", "Error: locator.click: Timeout exceeded"],
             "attachments": [{ "name": "screenshot", "path": "/workspace/test-results/cart.png" }]
           }
         ]
       }
     ]
   }
   ```

- Each `id` stands for one test in one project, so it is unique even when tests share a title, file, or project. Pass it exactly as returned.
- IDs are the same in CSV and JSON and at every detail level, for as long as the content of `results.json` stays the same. After another run, an old ID returns an error, even if the same test failed again.
- An unknown ID also returns an error. The tool never falls back to the full list.
- `failedCount` still counts every failed spec in the report, not just the selected one.
- `failureId` works with `brief` and `full` detail and always returns the `id`. With `groups`, it returns an error.

In a report with 258 failures, full details took 75,750 tokens for all failures and about 320 for one. The `brief` list took 18,058 tokens, or 19,865 with IDs (CSV, `o200k_base`, response text only).

#### Reading failures in pages

Pass `limit` to return only some of the failed specs, and `offset` to continue from a later one. `{ "offset": 0, "limit": 1, "format": "json", "pretty": true }` returns:

```json
{
  "failedCount": 2,
  "total": 2,
  "offset": 0,
  "limit": 1,
  "nextOffset": 1,
  "tests": [
    {
      "title": "Login test",
      "file": "login.spec.ts",
      "failures": [
        {
          "project": "chromium",
          "status": "failed",
          "error": "Expected: \"ok\"\nReceived: \"denied\"",
          "attachments": [{ "name": "screenshot" }]
        },
        {
          "project": "firefox",
          "status": "failed",
          "error": "Invalid credentials",
          "attachments": [{ "name": "screenshot" }]
        }
      ]
    }
  ]
}
```

- To get the next page, pass `nextOffset` as `offset`. On the last page it is `null` in JSON and left out of CSV.
- Pages count specs, not projects. A spec that fails in several projects is never split, so a CSV page can have more rows than `limit`.
- `total` is the number of specs that can be paged through. It equals `failedCount` unless `failureId` selects one failure, when it is `1`.
- An `offset` past the end returns no tests and no `nextOffset`. A negative or fractional value, or a `limit` of `0`, returns an error.
- Specs are in the same order as without paging. If `results.json` changes between two requests, start again from the first page. With `"includeIds": true`, IDs that end differently show that it changed.
- Without `offset` and `limit`, the response has all failures and none of these fields.

Smaller pages make the first response cheaper, but reading every page costs slightly more than one complete response. In a report with 258 failures (CSV, `o200k_base`, response text only):

| Page size | Pages | `brief` first page | `brief` all pages | `full` first page | `full` all pages |
| --------- | ----: | -----------------: | ----------------: | ----------------: | ---------------: |
| 5         |    52 |                354 |            19,379 |             1,458 |           77,280 |
| 25        |    11 |              1,703 |            18,411 |             7,176 |           75,963 |
| 50        |     6 |              3,452 |            18,356 |            14,511 |           75,888 |
| No paging |     1 |             18,058 |            18,058 |            75,750 |           75,750 |

### `get_test_attachment`

Reads the content of a named text attachment for a specific test from the last run.

| Input              | Type               | Description                                                                        |
| ------------------ | ------------------ | ---------------------------------------------------------------------------------- |
| `workingDirectory` | string (optional)  | See [Multi-worktree support](#multi-worktree-support). Defaults to `"."`.          |
| `testTitle`        | string             | Exact test title as shown in the report                                            |
| `attachmentName`   | string             | Attachment name, e.g. `error-context`, `ai-diagnosis`, `page-html`                 |
| `project`          | string (optional)  | Playwright project name, as in the `project` field of `get_failed_tests`           |
| `file`             | string (optional)  | Spec file, as in the `file` field of `get_failed_tests`                            |
| `format`           | enum (optional)    | `csv` (default) or `json`. See [Response formatting](#response-formatting).        |
| `pretty`           | boolean (optional) | Indent a JSON response with two spaces. Defaults to `false`. Has no effect on CSV. |

Returns: the test title, the `project` and `file` the attachment belongs to, the attachment name, and its content as text. Binary attachments and files over 1 MB are rejected with an error. Attachment paths recorded in `results.json` that escape `workingDirectory` (via `..` or absolute paths pointing elsewhere) are refused.

When more than one project or spec file has a matching attachment, the tool returns an ambiguity error instead of picking one. The error lists up to 10 matches and counts the rest. An attachment the tool cannot return (binary, oversized, unreadable, or outside `workingDirectory`) never makes a request ambiguous. When none can be returned, the error explains why the first one was refused. Pass `project`, `file`, or both to select a single attachment. A `project` or `file` that matches nothing returns a not-found error.

### `list_tests`

Lists tests without running them. By default, each test appears once with its spec file, enclosing `describe` suites, and tags. With `"detail": "full"`, the tool returns the same inventory as `npx playwright test --list`. With `"detail": "summary"`, it returns only the number of tests per project and spec file.

| Input              | Type                              | Description                                                                                                 |
| ------------------ | --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `workingDirectory` | string (optional)                 | See [Multi-worktree support](#multi-worktree-support). Defaults to `"."`.                                   |
| `detail`           | enum (optional)                   | `summary`, `brief` (default), or `full`. See [Response fields](#response-fields).                           |
| `tag`              | string (optional)                 | Filter by tag, e.g. `@smoke`. Cannot be combined with `grep`.                                               |
| `project`          | string or string array (optional) | One or more Playwright project names. See [Discovery filters](#discovery-filters).                          |
| `spec`             | string (optional)                 | Spec file path or pattern, with an optional line and column. See [Discovery filters](#discovery-filters).   |
| `grep`             | string (optional)                 | Regular expression that tests must match. See [Discovery filters](#discovery-filters).                      |
| `grepInvert`       | string (optional)                 | Regular expression that tests must not match. See [Discovery filters](#discovery-filters).                  |
| `timeout`          | integer (optional)                | Positive timeout in milliseconds for test discovery. Defaults to `30000` (30 seconds).                      |
| `env`              | object (optional)                 | Same allowlisted child-environment map as `run_tests`. See [Environment overrides](#environment-overrides). |
| `format`           | enum (optional)                   | `csv` (default) or `json`. See [Response formatting](#response-formatting).                                 |
| `pretty`           | boolean (optional)                | Indent a JSON response with two spaces. Defaults to `false`. Has no effect on CSV.                          |

#### Discovery filters

Playwright applies the filters itself, so they behave as they do in its [CLI](https://playwright.dev/docs/test-cli). A test must pass every filter you supply. The exception is tests in projects that the selected ones depend on: as in the CLI, they are listed whatever the other filters are.

| Input        | CLI equivalent  | Matching                                                                                                                                                                                                                                                                         |
| ------------ | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project`    | `--project`     | Case-insensitive project name. `*` is a wildcard. An array selects every project that matches any entry.                                                                                                                                                                         |
| `spec`       | file argument   | Case-insensitive regular expression matched against the absolute file path, e.g. `checkout.spec.ts`. Escape special characters such as `[` and `(` in file names. On Windows, `/` also matches the `\` in paths. Add `:line` or `:line:column` to select tests at that location. |
| `grep`       | `--grep`        | Case-insensitive regular expression matched against the project name, file, `describe` titles, test title, and tags, joined by spaces.                                                                                                                                           |
| `grepInvert` | `--grep-invert` | Same as `grep`, but matching tests are left out.                                                                                                                                                                                                                                 |

When `detail` is `summary` or `full`, or any of these four filters is set, the tool returns an error whenever Playwright exits with a failure. This includes unknown projects, invalid regular expressions, spec files that cannot be loaded, and filters that match no tests. The error contains Playwright's message. Without them, a request that finds no tests returns `"count": 0`.

#### Response fields

Use `summary` to see which files and projects have tests, and `brief` or `full` with `spec` when you need test titles.

In JSON, `summary` returns the same `count`, `logicalTestCount`, and `fileCount` as `full`, and a `files` array with one entry for each project and spec file that has tests:

```json
{
  "count": 5,
  "logicalTestCount": 3,
  "fileCount": 2,
  "files": [
    { "project": "chromium", "file": "cart.spec.ts", "tests": 2 },
    { "project": "chromium", "file": "login.spec.ts", "tests": 1 },
    { "project": "firefox", "file": "cart.spec.ts", "tests": 2 }
  ]
}
```

- `file` is the spec file that loads the tests, even when a helper file declares them. It is an absolute path when the file is outside the root test directory. To list its tests, pass it as `spec` with special characters escaped, `/` in front unless the path is absolute, and `$` at the end. For example, `/cart\.spec\.ts$` does not match `shopping-cart.spec.ts`. It still matches `admin/cart.spec.ts`. To rule that out, start with `^` and the absolute path.
- If all tests of a spec file come from one helper with another extension, such as `shared.js` for `cart.spec.ts`, Playwright reports the helper as `file`, and `spec` cannot select those tests. Use `grep` instead.
- `fileCount` counts the files that declare tests, so it can differ from the number of spec files in `files`.
- `project` is empty when the project has no name, as is usual in a configuration without projects. Projects that share a name have separate entries.

In JSON, `brief` returns `count` and a `tests` array. Each entry has `title`, `file`, `suites`, and `tags`. `suites` lists the titles of the enclosing `describe` blocks, outermost first, and is empty for top-level tests. Tests that share a title, such as tests declared in a loop over `describe` blocks, are distinguished by `suites`. A test configured for several Playwright projects is listed and counted once. When a helper file declares a `describe` block, `file` names the helper, and tests that several spec files load from that block are listed as one. Use `full` to list them separately.

```json
{
  "count": 2,
  "tests": [
    { "title": "opens donate page", "file": "donate.spec.ts", "suites": ["signed in"], "tags": [] },
    { "title": "opens donate page", "file": "donate.spec.ts", "suites": ["signed out"], "tags": [] }
  ]
}
```

`full` lists a test once for every project it is configured for:

- `count`: entries in `tests`, equal to the CLI total.
- `logicalTestCount`: distinct tests, ignoring projects. Entries that differ only in `project` are the same test.
- `fileCount`: distinct `file` values, equal to the CLI file count.
- `tests`: entries with `project`, `file`, `line`, `column`, `suites`, `title`, and `tags`. The location is where the test is declared. When a helper file declares the test, `specFile` names the spec file that loaded it. `project` is empty when the configuration defines no projects.

For example, this request selects one test in two projects:

```json
{
  "format": "json",
  "detail": "full",
  "project": ["Desktop Chrome", "Desktop Firefox"],
  "spec": "checkout.spec.ts",
  "grep": "shows total"
}
```

```json
{
  "count": 2,
  "logicalTestCount": 1,
  "fileCount": 1,
  "tests": [
    {
      "project": "Desktop Chrome",
      "file": "checkout.spec.ts",
      "line": 12,
      "column": 5,
      "suites": ["Checkout"],
      "title": "shows total",
      "tags": []
    },
    {
      "project": "Desktop Firefox",
      "file": "checkout.spec.ts",
      "line": 12,
      "column": 5,
      "suites": ["Checkout"],
      "title": "shows total",
      "tags": []
    }
  ]
}
```

To allow up to two minutes for discovery in a large project, call `list_tests` with these arguments.

```json
{ "timeout": 120000 }
```

If discovery times out, the error includes the effective limit in milliseconds.

---

## Attachments

Playwright attaches files to failed tests automatically. `get_test_attachment` can read any text attachment by name.

| Attachment name    | Source                                                                         | Present in every project |
| ------------------ | ------------------------------------------------------------------------------ | ------------------------ |
| `error-context`    | Playwright built-in — YAML accessibility tree snapshot at the point of failure | Yes                      |
| `screenshot`       | Playwright built-in — PNG screenshot (binary, not readable)                    | Yes                      |
| `video`            | Playwright built-in — WebM video (binary, not readable)                        | Yes                      |
| Custom attachments | Added via `testInfo.attach()` in your fixtures                                 | Depends on project       |

The `error-context` attachment is the most useful for projects without custom fixtures — it gives a semantic, structured view of the page at the moment of failure with no setup required.

---

## Installation

**Via npx (recommended)** — use the npx config shown in [Quick start](#quick-start). No local installation needed.

**From source:**

```bash
git clone https://github.com/hubertgajewski/playwright-report-mcp.git
cd playwright-report-mcp
npm install
npm run build
```

---

## Configuration

Add to your `.mcp.json` at the root of your project:

```json
{
  "mcpServers": {
    "playwright-report-mcp": {
      "command": "npx",
      "args": ["-y", "playwright-report-mcp"],
      "type": "stdio"
    }
  }
}
```

### Environment variables

| Variable          | Default                                        | Description                                                                                                                                                                                                      |
| ----------------- | ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PW_ALLOWED_DIRS` | `"."` (authorizes only the launch dir)         | `path.delimiter`-separated list of directories the `workingDirectory` parameter may point at. Entries may be absolute or relative (resolved once against launch cwd at startup).                                 |
| `PW_ALLOWED_ENV`  | unset (the `env` tool argument is disabled)    | Comma-separated list of environment variable names `run_tests` and `list_tests` may override. Unset or empty rejects any `env` argument and does not spawn. See [Environment overrides](#environment-overrides). |
| `PW_RESULTS_FILE` | `<workingDirectory>/test-results/results.json` | Absolute path to the JSON reporter output file. If set, overrides the per-call default for every call.                                                                                                           |

Set `PW_RESULTS_FILE` if your `playwright.config.ts` writes the report to a non-default location. Leave it unset in multi-worktree setups so each `workingDirectory` gets its own `test-results/results.json`.

### Multi-worktree support

`run_tests`, `list_tests`, `get_failed_tests`, and `get_test_attachment` all accept an optional `workingDirectory` parameter — absolute, or relative to the MCP server's launch directory. `get_run_status` also accepts `workingDirectory` when `runId` is omitted; when `runId` is supplied, any supplied `workingDirectory` must resolve to that run's recorded directory. This lets a single long-lived MCP session drive tests across multiple git worktrees without restarting.

Because a Playwright config is a Node module that executes on `playwright test` startup, the server guards the parameter with an allowlist. Callers that point `workingDirectory` at a directory outside `PW_ALLOWED_DIRS` get a structured error and no child process is spawned.

**Default (no worktrees).** Leave `PW_ALLOWED_DIRS` unset. The allowlist becomes `"."` — only the launch directory — and the default `workingDirectory` (also `"."`) resolves to the launch directory. Zero configuration.

**Sibling worktrees.** Set `PW_ALLOWED_DIRS=".."` in your `.mcp.json` to authorize every sibling of the launch directory. Relative entries resolve against the launch cwd at startup, so the same `.mcp.json` works for every contributor without baking in absolute paths:

```json
{
  "mcpServers": {
    "playwright-report-mcp": {
      "command": "npx",
      "args": ["-y", "playwright-report-mcp"],
      "env": { "PW_ALLOWED_DIRS": ".." },
      "type": "stdio"
    }
  }
}
```

Then point calls at any sibling worktree:

```jsonc
{
  "name": "run_tests",
  "arguments": { "workingDirectory": "../my-app-feat-auth" },
}
```

**Multiple projects.** Either launch the MCP client from each project and use the default allowlist, or set `PW_ALLOWED_DIRS` to the shared parent and pass `workingDirectory` per call. The allowlist check runs at a path-segment boundary, so an entry authorizing `/src/my-app` will not authorize `/src/my-app-evil`.

> **Breaking change (2.x → next):** the `PW_DIR` env var has been removed. Either launch the MCP client from inside the Playwright project directory (zero-config, default `workingDirectory: "."` works), or pass `workingDirectory` per call and set `PW_ALLOWED_DIRS` accordingly.

### Environment overrides

`run_tests` and `list_tests` accept an optional `env` map that is merged onto the MCP process environment before spawning Playwright. The child therefore sees operator-allowlisted overrides on top of launch env and the parent process. Playwright configs that load dotenv without overriding existing variables keep the tool-supplied value.

The `env` argument is off until the operator sets `PW_ALLOWED_ENV` in `.mcp.json`. That is the same containment model as `PW_ALLOWED_DIRS`: the human expands what the model may do; the model cannot widen it.

A hard denylist always wins over the allowlist (comparison is case-insensitive):

- prefixes `NODE_`, `LD_`, `DYLD_`, `NPM_CONFIG_` (npm commands started by Playwright, such as a `webServer`, read npm config from the environment)
- `PATH`, `HOME`, `DOTENV_CONFIG_PATH`
- proxy variables `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, `FTP_PROXY`
- any name matching `PASSWORD`, `SECRET`, `TOKEN`, `API_KEY`, `ACCESS_KEY`, `CREDENTIAL`, `PRIVATE_KEY`, `AUTH_SOCK`, or `AUTH_CONFIG`

Keys must be POSIX names (`^[A-Z_][A-Z0-9_]*$`). Values cannot contain a NUL and are capped at 256 characters, with at most 16 entries per call. The value of `ENV` is further restricted to `^[A-Za-z0-9._-]+$` so it cannot be used as a POSIX shell startup-file path (`ENV=/tmp/evil.sh` is rejected).

Secrets (basic auth, passwords, API keys) stay in the project `.env` or in MCP **launch** env. They are never tool arguments. `get_run_status` may list override **names** as `envKeys` and never echoes override **values**. There is no `envFile` tool argument.

**Target environment name** (`ENV=staging`):

```json
{
  "mcpServers": {
    "playwright-report-mcp": {
      "command": "npx",
      "args": ["-y", "playwright-report-mcp"],
      "env": {
        "PW_ALLOWED_DIRS": "..",
        "PW_ALLOWED_ENV": "ENV"
      },
      "type": "stdio"
    }
  }
}
```

```json
{
  "workingDirectory": "playwright/typescript",
  "env": { "ENV": "staging" }
}
```

**Other project switches** (`TEST_ENV` or `BASE_URL`):

```json
{
  "mcpServers": {
    "playwright-report-mcp": {
      "command": "npx",
      "args": ["-y", "playwright-report-mcp"],
      "env": { "PW_ALLOWED_ENV": "TEST_ENV,BASE_URL" },
      "type": "stdio"
    }
  }
}
```

```json
{ "env": { "TEST_ENV": "qa" } }
```

```json
{ "env": { "BASE_URL": "https://stage.example.com" } }
```

---

## Requirements

- macOS, Linux, or Windows
- Node.js 22+
- `@playwright/test` 1.40 or later, installed in the project folder or a parent folder
- JSON reporter configured in your Playwright project

Playwright's default reporters (`list` locally, `dot` on CI) write to stdout only — they produce no file that can be read after the run. Add the JSON reporter alongside whatever reporters you already use:

```ts
// playwright.config.ts
reporter: [
  ['json', { outputFile: 'test-results/results.json' }],
  ['html'],  // keep any existing reporters
  ['list'],
],
```

---

## Troubleshooting

**`No results.json found — run tests first`**

The JSON reporter is not configured or is writing to a different path. Verify your `playwright.config.ts` has `['json', { outputFile: 'test-results/results.json' }]`.

**`list_tests parsed 0 tests from non-empty output`**

The `--list` output format may have changed in your version of Playwright. Open an issue with your Playwright version and the raw stdout output.

**`Attachment "..." is binary and cannot be returned as text`**

`screenshot` and `video` attachments are binary files. Call `get_failed_tests` with `"detail": "full"` to get their paths and open them directly if needed.

**`Unknown failureId` or `failureId "..." belongs to a different report`**

The ID does not match a failure in the current `results.json`, or the file has changed since the ID was listed. Call `get_failed_tests` with `"includeIds": true` to get current IDs.

**`Attachment "..." for test "..." is ambiguous`**

Several projects or spec files produced an attachment with this name for the same test title. Pass the `project` and `file` values from `get_failed_tests` to `get_test_attachment`. If two matches share the same project and file, for example when one test saves two attachments with the same name, give the tests or attachments unique names.

**`Attachment "..." is too large to return inline`**

The attachment exceeds 1 MB. Call `get_failed_tests` with `"detail": "full"` and read the file directly from the returned path.

---

## Development

```bash
npm test          # run tests once
npm run test:watch  # watch mode
```

Runtime code lives under `src/` and compiles to `dist/`. Tests use [Vitest](https://vitest.dev/) with focused unit coverage for helpers plus MCP tool integration coverage via `InMemoryTransport`. No build step or Playwright installation required to run the regular test suite.

---

## Cutting a release

Releases are produced by pushing a `v*` tag. [`.github/workflows/release.yml`](.github/workflows/release.yml) picks up the tag, verifies the tag matches all three version fields, runs `npm ci` + `npm run build` + `npm test`, creates a GitHub Release with auto-generated notes categorized per `.github/release.yml` (Features / Bug fixes / Documentation / Dependencies / Other changes), and publishes to npm. [`.github/workflows/publish-mcp.yml`](.github/workflows/publish-mcp.yml) then chains off `Release` via `workflow_run` and publishes `server.json` to the MCP registry. Merging to `main` does not trigger a publish.

**Version lives in three places and all three must match the tag before pushing it:**

- `package.json` → `version`
- `server.json` → top-level `version`
- `server.json` → `packages[0].version`

Bump all three in one PR and merge to `main` before cutting the release. `release.yml` fails the run if the tag disagrees with any of these values.

**Ritual:**

```bash
# After the version-bump PR has merged to main:
git checkout main && git pull
git tag v1.0.5
git push origin v1.0.5
# → release.yml fires: verifies tag, builds, tests, creates GitHub Release, publishes to npm
# → publish-mcp.yml chains off Release and publishes server.json to the MCP registry
```

**Flow:**

1. Open a bump PR that updates all three version fields. Merge it to `main`.
2. Tag the bump commit `v<version>` and push the tag.
3. `release.yml` verifies tag/version alignment, runs `npm ci`, confirms the version is not already published on npm, runs `npm run build` + `npm test`, creates the GitHub Release, then publishes to npm with `npm publish --access public --provenance`.
4. `publish-mcp.yml` (triggered by `workflow_run` on `Release`) re-verifies the version fields, confirms the version is not already on the MCP registry, and publishes `server.json` to [registry.modelcontextprotocol.io](https://registry.modelcontextprotocol.io).

**No repository secrets required.** Both npm and the MCP registry authenticate via GitHub OIDC ([npm trusted publishers](https://docs.npmjs.com/trusted-publishers)). The trusted publisher for npm is configured on npmjs.com under the package's **Settings → Publishing access → Trusted Publisher** section — no `NPM_TOKEN` secret exists or is needed.

**Recovery from a failed publish:** npm refuses to republish an existing version and restricts unpublishing after 72 hours. If a publish fails for any reason, bump to the next patch version in a new PR and cut a new release — do not try to re-run the failed release.

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for bug reports, pull requests, development setup, and commit conventions.

---

## License

[MIT](LICENSE) — Copyright (c) [Hubert Gajewski](https://hubertgajewski.com)
