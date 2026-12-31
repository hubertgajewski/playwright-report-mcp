import { existsSync } from 'fs';
import { delimiter, dirname, join } from 'path';

/** The `node_modules` folders that apply to `dir`, nearest first. */
function nodeModulesDirs(dir: string): string[] {
  const parent = dirname(dir);
  return [join(dir, 'node_modules'), ...(parent === dir ? [] : nodeModulesDirs(parent))];
}

/**
 * Find the CLI file of the Playwright installation that `npx playwright` uses in
 * `dir`: the nearest one, in `dir` or a parent folder. Starting this file with
 * Node.js needs no shell. On Windows `npx` is a .cmd file, which does.
 */
export function findPlaywrightCli(dir: string): string | null {
  return (
    nodeModulesDirs(dir)
      .flatMap((modules) => ['@playwright/test', 'playwright'].map((pkg) => join(modules, pkg)))
      .map((pkgDir) => join(pkgDir, 'cli.js'))
      .find((cli) => existsSync(cli)) ?? null
  );
}

/**
 * Set up the environment that `npx` gives Playwright and its configuration: the
 * project's package executables on the PATH, so that a `webServer` command such
 * as `vite preview` can be found, and the folder the command was started in.
 */
export function playwrightEnv(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  // Windows usually names the variable "Path", and a copy of process.env is case-sensitive.
  const key = 'PATH' in env ? 'PATH' : (Object.keys(env).find((k) => /^path$/i.test(k)) ?? 'PATH');
  const bins = nodeModulesDirs(dir).map((modules) => join(modules, '.bin'));
  return {
    ...env,
    [key]: [...bins, ...(env[key] ? [env[key]] : [])].join(delimiter),
    INIT_CWD: dir,
  };
}

/** A file argument that selects only `path`: Playwright reads it as a regular expression. */
export function exactFileFilter(path: string): string {
  return `^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
}

/**
 * Let every "/" in a file filter also match a backslash. On Windows, Playwright
 * matches the filter against the native path and the file URL. A filter with "/"
 * could match only the URL, where spaces and other characters are encoded.
 */
export function windowsFileFilter(filter: string): string {
  // Playwright accepts /pattern/flags too, where the outer slashes are delimiters.
  const literal = filter.match(/^\/(.*)(\/[gi]*(?::\d+){0,2})$/);
  if (literal) return `/${matchBothSeparators(literal[1])}${literal[2]}`;
  return matchBothSeparators(filter);
}

function matchBothSeparators(pattern: string): string {
  // Tokens: an escaped character, a character class, or a plain slash. An unclosed
  // class extends to the end, so that the rest is not scanned again at every "[".
  return pattern.replace(/\\.|\[(?:\\[^]?|[^\]\\])*(?:\]|$)|\//g, (token) => {
    if (token === '/' || token === '\\/') return '[\\\\/]';
    return token.startsWith('[') ? classWithBothSeparators(token) : token;
  });
}

/** Extend a class from the outside, because adding to it could change a range such as `.-/`. */
function classWithBothSeparators(charClass: string): string {
  let matches: RegExp;
  try {
    matches = new RegExp(charClass);
  } catch {
    // Playwright reports the invalid expression.
    return charClass;
  }
  const slash = matches.test('/');
  const backslash = matches.test('\\');
  if (slash && !backslash) return `(?:${charClass}|\\\\)`;
  if (!slash && backslash && charClass.startsWith('[^')) return `(?:(?!\\\\)${charClass})`;
  return charClass;
}
