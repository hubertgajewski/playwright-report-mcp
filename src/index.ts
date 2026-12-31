#!/usr/bin/env node
import { realpathSync } from 'fs';
import { constants as osConstants } from 'os';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { fileURLToPath } from 'url';
import { formatStartupBanner, loadConfig, parseAllowedDirs } from './config.js';
import { loadPackageMeta } from './package-meta.js';
import { isInside } from './path-policy.js';
import { shutDownPlaywright } from './playwright-process.js';
import { buildListTestsCmd, collectSpecs, parseListJson } from './results.js';
import { createServer } from './server.js';

const defaultConfig = loadConfig();
const server = createServer({ config: defaultConfig });
const ALLOWED_DIRS = defaultConfig.allowedDirs;

function isDirectRun(argvEntry: string | undefined): boolean {
  if (!argvEntry) return false;
  try {
    return realpathSync(argvEntry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

export {
  ALLOWED_DIRS,
  buildListTestsCmd,
  collectSpecs,
  createServer,
  formatStartupBanner,
  isInside,
  loadConfig,
  loadPackageMeta,
  parseAllowedDirs,
  parseListJson,
  server,
};

if (isDirectRun(process.argv[1])) {
  process.stderr.write(
    formatStartupBanner(
      defaultConfig.launchCwd,
      defaultConfig.allowedDirs,
      process.env.PW_ALLOWED_DIRS,
      defaultConfig.allowedEnv
    )
  );
  serveStdio(() => createServer({ config: defaultConfig }));

  // Without the server, nothing would enforce the timeout of an active run. The first
  // event stops the runs. A client that closes stdin often sends a signal soon after.
  let shutdown: Promise<void> | undefined;
  const shutDown = () => (shutdown ??= shutDownPlaywright());
  process.stdin.once('end', shutDown).once('close', shutDown);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => {
      void shutDown().finally(() => process.exit(128 + osConstants.signals[signal]));
    });
  }
}
