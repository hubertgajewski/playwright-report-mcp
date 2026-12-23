import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';
import {
  client,
  deleteReport,
  parseAttachmentResult,
  parseFailedTestsResult,
  resultsDir,
  setupMcpClient,
  trySymlink,
  writeCustomReport,
  writeDefaultReport,
} from './helpers/mcp.js';
import type { TextContent } from './helpers/mcp.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Track descriptors the server opens through fs.openSync so tests can check how
// many it holds at once and which files it reads, and make reads of chosen
// files fail the way a failing disk would. Otherwise the wrappers behave
// exactly like fs.
const openFds = vi.hoisted(() => ({
  current: 0,
  peak: 0,
  paths: new Map<number, string>(),
  readPaths: new Set<string>(),
  failReads: new Set<string>(),
}));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const fd = actual.openSync(...args);
      openFds.current++;
      openFds.peak = Math.max(openFds.peak, openFds.current);
      openFds.paths.set(fd, String(args[0]));
      return fd;
    },
    closeSync: (fd: number) => {
      actual.closeSync(fd);
      openFds.current--;
      openFds.paths.delete(fd);
    },
    readSync: ((fd: number, ...rest: unknown[]) => {
      const path = openFds.paths.get(fd);
      if (path !== undefined) {
        openFds.readPaths.add(path);
        if (openFds.failReads.has(path))
          throw Object.assign(new Error(`EIO: i/o error, read`), { code: 'EIO' });
      }
      return (actual.readSync as (...a: unknown[]) => number)(fd, ...rest);
    }) as typeof actual.readSync,
  };
});

setupMcpClient();

describe('get_test_attachment', () => {
  it('returns attachment content', async () => {
    const data = parseAttachmentResult(
      await client.callTool({
        name: 'get_test_attachment',
        arguments: {
          testTitle: 'login fails with wrong password',
          attachmentName: 'diagnosis',
          format: 'json',
        },
      })
    );
    expect(data.content).toContain('Button selector');
  });

  it('returns error for unknown test', async () => {
    const result = await client.callTool({
      name: 'get_test_attachment',
      arguments: { testTitle: 'nonexistent test', attachmentName: 'diagnosis' },
    });
    expect(result.isError).toBe(true);
  });

  it('returns error for unknown attachment', async () => {
    const result = await client.callTool({
      name: 'get_test_attachment',
      arguments: { testTitle: 'login fails with wrong password', attachmentName: 'screenshot' },
    });
    expect(result.isError).toBe(true);
  });
});

describe('get_test_attachment — error gates', () => {
  afterEach(() => writeDefaultReport());

  it('returns error when results.json is missing', async () => {
    deleteReport();
    const result = await client.callTool({
      name: 'get_test_attachment',
      arguments: { testTitle: 'anything', attachmentName: 'anything' },
    });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('No results.json');
  });

  it('rejects binary attachments with a descriptive error', async () => {
    const binaryPath = join(resultsDir, 'screenshot.png');
    try {
      writeFileSync(binaryPath, 'fake-png-bytes');
      writeCustomReport({
        suites: [
          {
            title: 'x.spec.ts',
            file: 'tests/x.spec.ts',
            specs: [
              {
                title: 'binary test',
                file: 'tests/x.spec.ts',
                line: 1,
                ok: false,
                tests: [
                  {
                    projectName: 'Chromium',
                    status: 'unexpected',
                    results: [
                      {
                        status: 'failed',
                        duration: 10,
                        attachments: [
                          { name: 'screenshot', contentType: 'image/png', path: binaryPath },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        stats: { expected: 0, unexpected: 1, skipped: 0, duration: 10 },
      });

      const result = await client.callTool({
        name: 'get_test_attachment',
        arguments: { testTitle: 'binary test', attachmentName: 'screenshot' },
      });
      expect(result.isError).toBe(true);
      const text = (result.content as TextContent[])[0].text;
      expect(text).toContain('binary');
      expect(text).toContain('image/png');
    } finally {
      rmSync(binaryPath, { force: true });
    }
  });

  it('rejects attachments larger than MAX_BYTES', async () => {
    const bigPath = join(resultsDir, 'big.txt');
    try {
      writeFileSync(bigPath, 'x'.repeat(1_000_001));
      writeCustomReport({
        suites: [
          {
            title: 'x.spec.ts',
            file: 'tests/x.spec.ts',
            specs: [
              {
                title: 'big test',
                file: 'tests/x.spec.ts',
                line: 1,
                ok: false,
                tests: [
                  {
                    projectName: 'Chromium',
                    status: 'unexpected',
                    results: [
                      {
                        status: 'failed',
                        duration: 10,
                        attachments: [{ name: 'diag', contentType: 'text/plain', path: bigPath }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        stats: { expected: 0, unexpected: 1, skipped: 0, duration: 10 },
      });

      const result = await client.callTool({
        name: 'get_test_attachment',
        arguments: { testTitle: 'big test', attachmentName: 'diag' },
      });
      expect(result.isError).toBe(true);
      expect((result.content as TextContent[])[0].text).toContain('too large');
    } finally {
      rmSync(bigPath, { force: true });
    }
  });

  it('falls through to "not found" when the attachment file is missing from disk', async () => {
    writeCustomReport({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'ghost test',
              file: 'tests/x.spec.ts',
              line: 1,
              ok: false,
              tests: [
                {
                  projectName: 'Chromium',
                  status: 'unexpected',
                  results: [
                    {
                      status: 'failed',
                      duration: 10,
                      attachments: [
                        {
                          name: 'diag',
                          contentType: 'text/plain',
                          path: join(resultsDir, 'does-not-exist.txt'),
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      stats: { expected: 0, unexpected: 1, skipped: 0, duration: 10 },
    });

    const result = await client.callTool({
      name: 'get_test_attachment',
      arguments: { testTitle: 'ghost test', attachmentName: 'diag' },
    });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('not found');
  });
});

describe('get_test_attachment — skips entries without result attempts', () => {
  afterEach(() => writeDefaultReport());

  it('falls through from a missing-on-disk attachment to a later test entry with a readable file', async () => {
    // The first project lists the attachment but its file is gone from disk; the loop must
    // continue past the swallowed statSync error and return content from the second project.
    const workingPath = join(resultsDir, 'works.txt');
    writeFileSync(workingPath, 'readable payload');
    try {
      writeCustomReport({
        suites: [
          {
            title: 'x.spec.ts',
            file: 'tests/x.spec.ts',
            specs: [
              {
                title: 'shared name',
                file: 'tests/x.spec.ts',
                line: 1,
                ok: false,
                tests: [
                  {
                    projectName: 'Chromium',
                    status: 'unexpected',
                    results: [
                      {
                        status: 'failed',
                        duration: 10,
                        attachments: [
                          {
                            name: 'diag',
                            contentType: 'text/plain',
                            path: join(resultsDir, 'missing.txt'),
                          },
                        ],
                      },
                    ],
                  },
                  {
                    projectName: 'Firefox',
                    status: 'unexpected',
                    results: [
                      {
                        status: 'failed',
                        duration: 10,
                        attachments: [
                          { name: 'diag', contentType: 'text/plain', path: workingPath },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
        stats: { expected: 0, unexpected: 1, skipped: 0, duration: 20 },
      });

      const data = parseAttachmentResult(
        await client.callTool({
          name: 'get_test_attachment',
          arguments: { testTitle: 'shared name', attachmentName: 'diag', format: 'json' },
        })
      );
      expect(data.content).toBe('readable payload');
    } finally {
      try {
        unlinkSync(workingPath);
      } catch {
        // already gone
      }
    }
  });

  it('continues past tests whose results array is empty and returns not-found', async () => {
    writeCustomReport({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'mixed',
              file: 'tests/x.spec.ts',
              line: 1,
              ok: false,
              tests: [
                { projectName: 'Chromium', status: 'unexpected', results: [] },
                {
                  projectName: 'Firefox',
                  status: 'unexpected',
                  results: [{ status: 'failed', duration: 10, attachments: [] }],
                },
              ],
            },
          ],
        },
      ],
      stats: { expected: 0, unexpected: 1, skipped: 0, duration: 10 },
    });
    const result = await client.callTool({
      name: 'get_test_attachment',
      arguments: { testTitle: 'mixed', attachmentName: 'diag' },
    });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('not found');
  });
});

describe('get_test_attachment — project and file selectors', () => {
  const TITLE = 'checkout fails';
  const written: string[] = [];

  const OVERSIZED = 'x'.repeat(1_000_001);

  function attachmentFile(label: string, content = `diagnosis from ${label}`): string {
    const path = join(resultsDir, `selector-${label}.txt`);
    writeFileSync(path, content);
    written.push(path);
    return path;
  }

  type Attachment = { name: string; contentType: string; path?: string };

  function testWith(projectName: string, attachments: Attachment[]) {
    return {
      projectName,
      status: 'unexpected',
      results: [{ status: 'failed', duration: 10, attachments }],
    };
  }

  function failingTest(projectName: string, path: string, contentType = 'text/plain') {
    return testWith(projectName, [{ name: 'diagnosis', contentType, path }]);
  }

  function suite(file: string, tests: ReturnType<typeof failingTest>[]) {
    return {
      title: file,
      file,
      specs: [{ title: TITLE, file, line: 1, ok: false, tests }],
    };
  }

  function writeSuites(suites: ReturnType<typeof suite>[]) {
    writeCustomReport({
      suites,
      stats: { expected: 0, unexpected: suites.length, skipped: 0, duration: 10 },
    });
  }

  // Chromium and Firefox run the same failing spec; Chromium comes first.
  function writeTwoProjects() {
    writeSuites([
      suite('tests/a.spec.ts', [
        failingTest('Chromium', attachmentFile('chromium')),
        failingTest('Firefox', attachmentFile('firefox')),
      ]),
    ]);
  }

  // Two spec files contain an identically titled test in the same project.
  function writeTwoFiles() {
    writeSuites([
      suite('tests/a.spec.ts', [failingTest('Chromium', attachmentFile('file-a'))]),
      suite('tests/b.spec.ts', [failingTest('Chromium', attachmentFile('file-b'))]),
    ]);
  }

  async function callAttachment(args: Record<string, unknown>) {
    return client.callTool({
      name: 'get_test_attachment',
      arguments: { testTitle: TITLE, attachmentName: 'diagnosis', format: 'json', ...args },
    });
  }

  async function callAttachmentError(args: Record<string, unknown>): Promise<string> {
    const result = await callAttachment(args);
    expect(result.isError).toBe(true);
    return (result.content as TextContent[])[0].text;
  }

  afterEach(() => {
    writeDefaultReport();
    for (const path of written.splice(0)) rmSync(path, { recursive: true, force: true });
    openFds.failReads.clear();
    openFds.readPaths.clear();
  });

  it('returns only the requested project when projects share an attachment name', async () => {
    writeTwoProjects();
    const data = parseAttachmentResult(await callAttachment({ project: 'Firefox' }));
    expect(data).toMatchObject({
      project: 'Firefox',
      file: 'tests/a.spec.ts',
      content: 'diagnosis from firefox',
    });
  });

  it('returns the attachment from the requested file when titles repeat across files', async () => {
    writeTwoFiles();
    const data = parseAttachmentResult(await callAttachment({ file: 'tests/b.spec.ts' }));
    expect(data).toMatchObject({
      project: 'Chromium',
      file: 'tests/b.spec.ts',
      content: 'diagnosis from file-b',
    });
  });

  it('accepts project and file values exactly as get_failed_tests reports them', async () => {
    writeTwoProjects();
    const failed = parseFailedTestsResult(
      await client.callTool({ name: 'get_failed_tests', arguments: { format: 'json' } })
    );
    const test = failed.tests.find((t) => t.title === TITLE)!;
    const firefox = test.failures.find((f) => f.project === 'Firefox')!;
    expect(firefox.attachments).toEqual([{ name: 'diagnosis' }]);

    const data = parseAttachmentResult(
      await callAttachment({ project: firefox.project, file: test.file })
    );
    expect(data.content).toBe('diagnosis from firefox');
  });

  it.each([
    ['projects', writeTwoProjects, ['project "Chromium"', 'project "Firefox"']],
    ['files', writeTwoFiles, ['file "tests/a.spec.ts"', 'file "tests/b.spec.ts"']],
  ] as const)(
    'rejects an ambiguous request across %s without returning content',
    async (_label, write, expected) => {
      write();
      const text = await callAttachmentError({});
      expect(text).toContain('ambiguous');
      expect(text).toContain('Pass project and/or file');
      for (const part of expected) expect(text).toContain(part);
      expect(text).not.toContain('diagnosis from');
    }
  );

  it('lists at most 10 matches in the ambiguity error and counts the rest', async () => {
    const projects = Array.from({ length: 12 }, (_, i) => `P${String(i).padStart(2, '0')}`);
    writeSuites([
      suite(
        'tests/a.spec.ts',
        projects.map((p) => failingTest(p, attachmentFile(p)))
      ),
    ]);
    const text = await callAttachmentError({});
    expect(text).toContain('12 matches');
    expect(text).toContain('project "P09"');
    expect(text).not.toContain('project "P10"');
    expect(text).toContain('...and 2 more');
  });

  it('rejects a request that a project selector alone cannot disambiguate', async () => {
    writeTwoFiles();
    expect(await callAttachmentError({ project: 'Chromium' })).toContain('ambiguous');
  });

  it('explains when matches share the same project and file', async () => {
    writeSuites([
      suite('tests/a.spec.ts', [failingTest('Chromium', attachmentFile('first'))]),
      suite('tests/a.spec.ts', [failingTest('Chromium', attachmentFile('second'))]),
    ]);
    const text = await callAttachmentError({ project: 'Chromium', file: 'tests/a.spec.ts' });
    expect(text).toContain('ambiguous');
    expect(text).toContain('give the tests or attachments unique names');
    expect(text).not.toContain('diagnosis from');
  });

  it('returns not-found for an unknown project instead of falling back', async () => {
    writeTwoProjects();
    expect(await callAttachmentError({ project: 'WebKit' })).toBe(
      'ERROR: Attachment "diagnosis" not found for test "checkout fails" (project "WebKit").'
    );
  });

  it('returns not-found for an unknown file instead of falling back', async () => {
    writeTwoProjects();
    expect(await callAttachmentError({ project: 'Firefox', file: 'tests/missing.spec.ts' })).toBe(
      'ERROR: Test not found in last report: "checkout fails" in file "tests/missing.spec.ts"'
    );
  });

  it('returns not-found when the selected project has no readable attachment', async () => {
    writeSuites([
      suite('tests/a.spec.ts', [
        failingTest('Chromium', attachmentFile('chromium')),
        failingTest('Firefox', join(resultsDir, 'selector-gone.txt')),
      ]),
    ]);
    const text = await callAttachmentError({ project: 'Firefox' });
    expect(text).toContain('not found');
    expect(text).not.toContain('diagnosis from chromium');
  });

  // A match the tool would refuse anyway must not make the request ambiguous.
  it.each([
    ['readable first', ['Chromium', 'Firefox'], 'Chromium'],
    ['oversized first', ['Firefox', 'Chromium'], 'Chromium'],
  ] as const)(
    'returns the readable match when the other is oversized (%s)',
    async (_label, order, readableProject) => {
      const make = (p: string) =>
        p === readableProject
          ? failingTest(p, attachmentFile(p.toLowerCase()))
          : failingTest(p, attachmentFile(`${p.toLowerCase()}-big`, OVERSIZED));
      writeSuites([suite('tests/a.spec.ts', order.map(make))]);
      const data = parseAttachmentResult(await callAttachment({}));
      expect(data).toMatchObject({ project: 'Chromium', content: 'diagnosis from chromium' });
    }
  );

  it('returns the readable match when the other is binary', async () => {
    writeSuites([
      suite('tests/a.spec.ts', [
        failingTest('Chromium', attachmentFile('chromium-png'), 'image/png'),
        failingTest('Firefox', attachmentFile('firefox')),
      ]),
    ]);
    const data = parseAttachmentResult(await callAttachment({}));
    expect(data).toMatchObject({ project: 'Firefox', content: 'diagnosis from firefox' });
  });

  it('returns the readable match when the other escapes workingDirectory', async () => {
    writeSuites([
      suite('tests/a.spec.ts', [
        failingTest('Chromium', '/etc/passwd'),
        failingTest('Firefox', attachmentFile('firefox')),
      ]),
    ]);
    const result = await callAttachment({});
    const data = parseAttachmentResult(result);
    expect(data).toMatchObject({ project: 'Firefox', content: 'diagnosis from firefox' });
    expect((result.content as TextContent[])[0].text).not.toContain('/etc/passwd');
  });

  it('reports the first refusal in report order when no match is readable', async () => {
    writeSuites([
      suite('tests/a.spec.ts', [
        failingTest('Chromium', attachmentFile('chromium-big', OVERSIZED)),
        failingTest('Firefox', attachmentFile('firefox-png'), 'image/png'),
      ]),
    ]);
    const text = await callAttachmentError({});
    expect(text).toContain('too large');
    expect(text).not.toContain('ambiguous');
  });

  it("reports the selected project's refusal instead of another project's content", async () => {
    writeSuites([
      suite('tests/a.spec.ts', [
        failingTest('Chromium', attachmentFile('chromium')),
        failingTest('Firefox', attachmentFile('firefox-big', OVERSIZED)),
      ]),
    ]);
    const text = await callAttachmentError({ project: 'Firefox' });
    expect(text).toContain('too large');
    expect(text).not.toContain('diagnosis from chromium');
  });

  it('checks every same-named attachment in one result, not only the first', async () => {
    writeSuites([
      suite('tests/a.spec.ts', [
        testWith('Chromium', [
          { name: 'diagnosis', contentType: 'text/plain' },
          { name: 'diagnosis', contentType: 'text/plain', path: attachmentFile('big', OVERSIZED) },
          { name: 'diagnosis', contentType: 'text/plain', path: attachmentFile('second') },
        ]),
      ]),
    ]);
    const data = parseAttachmentResult(await callAttachment({}));
    expect(data.content).toBe('diagnosis from second');
  });

  it('rejects two readable same-named attachments in one result as indistinguishable', async () => {
    writeSuites([
      suite('tests/a.spec.ts', [
        testWith('Chromium', [
          { name: 'diagnosis', contentType: 'text/plain', path: attachmentFile('step-1') },
          { name: 'diagnosis', contentType: 'text/plain', path: attachmentFile('step-2') },
        ]),
      ]),
    ]);
    const text = await callAttachmentError({ project: 'Chromium', file: 'tests/a.spec.ts' });
    expect(text).toContain('ambiguous: 2 matches');
    expect(text).toContain('give the tests or attachments unique names');
    expect(text).not.toContain('diagnosis from');
  });

  it('returns the readable match when the other path is a directory', async () => {
    const dir = join(resultsDir, 'selector-dir');
    mkdirSync(dir, { recursive: true });
    written.push(dir);
    writeSuites([
      suite('tests/a.spec.ts', [
        failingTest('Chromium', dir),
        failingTest('Firefox', attachmentFile('firefox')),
      ]),
    ]);
    const data = parseAttachmentResult(await callAttachment({}));
    expect(data).toMatchObject({ project: 'Firefox', content: 'diagnosis from firefox' });

    expect(await callAttachmentError({ project: 'Chromium' })).toContain('is not a regular file');
  });

  it('returns the readable match when the other file cannot be opened', async () => {
    const locked = attachmentFile('locked');
    chmodSync(locked, 0o000);
    try {
      accessSync(locked, fsConstants.R_OK);
      console.warn('[test] permissions not enforced for this user — skipping');
      return;
    } catch {
      // expected: the file is unreadable
    }
    try {
      writeSuites([
        suite('tests/a.spec.ts', [
          failingTest('Chromium', locked),
          failingTest('Firefox', attachmentFile('firefox')),
        ]),
      ]);
      const data = parseAttachmentResult(await callAttachment({}));
      expect(data).toMatchObject({ project: 'Firefox', content: 'diagnosis from firefox' });

      expect(await callAttachmentError({ project: 'Chromium' })).toContain(
        'cannot be opened (EACCES)'
      );
    } finally {
      chmodSync(locked, 0o644);
    }
  });

  it('returns the readable match when the other sits in a folder that cannot be entered', async () => {
    const blockedDir = join(resultsDir, 'selector-blocked');
    mkdirSync(blockedDir, { recursive: true });
    written.push(blockedDir);
    const hidden = join(blockedDir, 'diagnosis.txt');
    writeFileSync(hidden, 'diagnosis from chromium');
    chmodSync(blockedDir, 0o000);
    try {
      try {
        accessSync(hidden);
        console.warn('[test] permissions not enforced for this user — skipping');
        return;
      } catch {
        // expected: the folder cannot be searched
      }
      writeSuites([
        suite('tests/a.spec.ts', [
          failingTest('Chromium', hidden),
          failingTest('Firefox', attachmentFile('firefox')),
        ]),
      ]);
      const data = parseAttachmentResult(await callAttachment({}));
      expect(data).toMatchObject({ project: 'Firefox', content: 'diagnosis from firefox' });
      expect(await callAttachmentError({ project: 'Chromium' })).toContain(
        'cannot be opened (EACCES)'
      );
    } finally {
      chmodSync(blockedDir, 0o755);
    }
  });

  // Paths are compared after realpath, because the server opens canonical paths.
  const canonical = (path: string) => realpathSync(path);

  it('skips a match whose read fails and returns the readable one', async () => {
    const chromium = attachmentFile('chromium');
    openFds.failReads.add(canonical(chromium));
    writeSuites([
      suite('tests/a.spec.ts', [
        failingTest('Chromium', chromium),
        failingTest('Firefox', attachmentFile('firefox-big', OVERSIZED)),
        failingTest('WebKit', attachmentFile('webkit')),
      ]),
    ]);
    const data = parseAttachmentResult(await callAttachment({}));
    expect(data).toMatchObject({ project: 'WebKit', content: 'diagnosis from webkit' });
    expect(await callAttachmentError({ project: 'Chromium' })).toContain('cannot be read (EIO)');
    expect(openFds.current).toBe(0);
  });

  it('reads only two matches to settle ambiguity and still counts the rest', async () => {
    const webkit = attachmentFile('webkit');
    writeSuites([
      suite('tests/a.spec.ts', [
        failingTest('Chromium', attachmentFile('chromium')),
        failingTest('Firefox', attachmentFile('firefox')),
        failingTest('WebKit', webkit),
      ]),
    ]);
    const text = await callAttachmentError({});
    expect(text).toContain('3 matches');
    expect(text).toContain('project "WebKit"');
    expect(openFds.readPaths.size).toBe(2);
    expect(openFds.readPaths.has(canonical(webkit))).toBe(false);
    expect(openFds.current).toBe(0);
  });

  it('holds one descriptor at a time and closes them all', async () => {
    const projects = Array.from({ length: 20 }, (_, i) => `P${i}`);
    writeSuites([
      suite(
        'tests/a.spec.ts',
        projects.map((p) => failingTest(p, attachmentFile(p)))
      ),
    ]);
    openFds.current = 0;
    openFds.peak = 0;
    expect(await callAttachmentError({})).toContain('20 matches');
    expect(openFds.peak).toBe(1);
    expect(openFds.current).toBe(0);

    const data = parseAttachmentResult(await callAttachment({ project: 'P7' }));
    expect(data.content).toBe('diagnosis from P7');
    expect(openFds.current).toBe(0);
  });

  it('returns the only match without selectors and reports its project and file', async () => {
    writeSuites([suite('tests/a.spec.ts', [failingTest('Firefox', attachmentFile('only'))])]);
    const data = parseAttachmentResult(await callAttachment({}));
    expect(data).toEqual({
      testTitle: TITLE,
      project: 'Firefox',
      file: 'tests/a.spec.ts',
      attachmentName: 'diagnosis',
      content: 'diagnosis from only',
    });
  });
});

describe('get_test_attachment — path-traversal defense', () => {
  afterEach(() => writeDefaultReport());

  // Acceptance criterion: attachment paths that escape workingDirectory must
  // be rejected even if results.json records them. Craft a results.json whose
  // attachment.path contains `..` components that escape the working dir.
  it('rejects an attachment whose recorded path escapes workingDirectory via ..', async () => {
    const escapingPath = join(resultsDir, '..', '..', '..', 'etc', 'passwd');
    writeCustomReport({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'traversal test',
              file: 'tests/x.spec.ts',
              line: 1,
              ok: false,
              tests: [
                {
                  projectName: 'Chromium',
                  status: 'unexpected',
                  results: [
                    {
                      status: 'failed',
                      duration: 10,
                      attachments: [
                        { name: 'diag', contentType: 'text/plain', path: escapingPath },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      stats: { expected: 0, unexpected: 1, skipped: 0, duration: 10 },
    });

    const result = await client.callTool({
      name: 'get_test_attachment',
      arguments: {
        workingDirectory: 'test/fixtures',
        testTitle: 'traversal test',
        attachmentName: 'diag',
      },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('escapes workingDirectory');
  });

  it('rejects an absolute attachment path outside workingDirectory', async () => {
    writeCustomReport({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'absolute test',
              file: 'tests/x.spec.ts',
              line: 1,
              ok: false,
              tests: [
                {
                  projectName: 'Chromium',
                  status: 'unexpected',
                  results: [
                    {
                      status: 'failed',
                      duration: 10,
                      attachments: [
                        { name: 'diag', contentType: 'text/plain', path: '/etc/passwd' },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      stats: { expected: 0, unexpected: 1, skipped: 0, duration: 10 },
    });

    const result = await client.callTool({
      name: 'get_test_attachment',
      arguments: {
        workingDirectory: 'test/fixtures',
        testTitle: 'absolute test',
        attachmentName: 'diag',
      },
    });
    expect(result.isError).toBe(true);
    expect((result.content as TextContent[])[0].text).toContain('escapes workingDirectory');
  });
});

describe('get_test_attachment — symlink-based exfiltration (security)', () => {
  const fixtures = fileURLToPath(new URL('./fixtures', import.meta.url));
  const attachmentSymlinkPath = join(fixtures, 'test-results', 'sneaky.txt');
  let secretPath: string;

  beforeAll(() => {
    // A secret file OUTSIDE the working directory (test/fixtures). Represents
    // anything the MCP process could otherwise read — ~/.ssh/id_rsa, .env, etc.
    const secretDir = mkdtempSync(join(tmpdir(), 'pw-report-mcp-secret-'));
    secretPath = join(secretDir, 'id_rsa');
    writeFileSync(secretPath, '-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n');
  });

  afterAll(() => {
    rmSync(secretPath, { force: true });
    rmSync(join(secretPath, '..'), { recursive: true, force: true });
  });

  afterEach(() => {
    writeDefaultReport();
    try {
      unlinkSync(attachmentSymlinkPath);
    } catch {
      // absent
    }
  });

  // The attacker-controlled results.json declares a text attachment whose
  // path is a symlink pointing at a secret file outside the working dir.
  // Without canonicalizing the attachment path before readFileSync, the
  // server would follow the symlink and return the secret contents.
  it('rejects an attachment whose path is a symlink escaping workingDirectory', async () => {
    if (!trySymlink(secretPath, attachmentSymlinkPath)) {
      console.warn('[test] symlinkSync unavailable — skipping');
      return;
    }
    writeCustomReport({
      suites: [
        {
          title: 'x.spec.ts',
          file: 'tests/x.spec.ts',
          specs: [
            {
              title: 'symlink test',
              file: 'tests/x.spec.ts',
              line: 1,
              ok: false,
              tests: [
                {
                  projectName: 'Chromium',
                  status: 'unexpected',
                  results: [
                    {
                      status: 'failed',
                      duration: 10,
                      attachments: [
                        {
                          name: 'diag',
                          contentType: 'text/plain',
                          path: attachmentSymlinkPath,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      stats: { expected: 0, unexpected: 1, skipped: 0, duration: 10 },
    });

    const result = await client.callTool({
      name: 'get_test_attachment',
      arguments: {
        workingDirectory: 'test/fixtures',
        testTitle: 'symlink test',
        attachmentName: 'diag',
      },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as TextContent[])[0].text;
    expect(text).toContain('resolves via symlink');
    expect(text).toContain('escapes workingDirectory');
    expect(text).not.toContain('BEGIN PRIVATE KEY');
  });
});
