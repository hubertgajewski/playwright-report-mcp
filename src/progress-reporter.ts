// Loaded by the project's Playwright installation. Keep this module independent
// of the project's Playwright version and of the MCP server's dependencies.
export default class ProgressReporter {
  private readonly started = new Set<string>();
  private total = 0;

  printsToStdio() {
    // Preserve Playwright's default console reporter for file-only configurations.
    return false;
  }

  onBegin(_config: unknown, suite: { allTests(): unknown[] }) {
    this.total = suite.allTests().length;
    this.report();
  }

  onTestBegin(test: { id: string }) {
    if (this.started.has(test.id)) return;
    this.started.add(test.id);
    this.report();
  }

  private report() {
    // npx forwards stderr, leaving stdout (including JSON) intact.
    process.stderr.write(`${process.env.PW_MCP_RUN_ID}[${this.started.size}/${this.total}]\n`);
  }
}
