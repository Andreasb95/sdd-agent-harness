import { exec, execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { VerificationFailure, VerificationGate } from './verificationGate';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const TSC_DIAGNOSTIC_RE = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.+)$/;
const TEST_STACK_FILE_RE =
  /(?:file:\/\/\/?([A-Za-z]:\/[^\s:()]+|\/[^\s:()]+)|\(?([A-Za-z0-9_./\\-]+\.(?:[cm]?[jt]sx?|json)):(\d+)(?::\d+)?\)?)/g;

/**
 * Extracts normalized workspace-relative file paths from test runner / stack-trace output.
 */
export function parseTestFailurePaths(output: string, workspaceRoot: string): VerificationFailure[] {
  const root = path.resolve(workspaceRoot);
  const seen = new Set<string>();
  const failures: VerificationFailure[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    TEST_STACK_FILE_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TEST_STACK_FILE_RE.exec(line)) !== null) {
      let candidate = match[1] ?? match[2] ?? '';
      const lineStr = match[3];
      if (!candidate) continue;

      candidate = decodeURIComponent(candidate).replace(/\\/g, '/');
      if (candidate.includes('node_modules/') || candidate.startsWith('node:')) continue;

      let relPath = candidate;
      if (path.isAbsolute(candidate) || /^[A-Za-z]:\//.test(candidate)) {
        const computed = path.relative(root, path.resolve(candidate));
        if (computed.startsWith('..') || path.isAbsolute(computed)) continue;
        relPath = computed.replace(/\\/g, '/');
      } else {
        relPath = candidate.replace(/^\.\//, '');
      }

      if (relPath.startsWith('dist/')) continue;

      const lineNumber = lineStr ? Number(lineStr) : undefined;
      const key = `${relPath}:${lineNumber ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);

      failures.push({
        filePath: relPath,
        lineNumber,
        problem: line.slice(0, 300),
        source: 'test',
      });
    }
  }

  return failures;
}

/**
 * Parses `tsc --noEmit` stdout/stderr into normalized VerificationFailure records.
 */
export function parseTscDiagnostics(output: string, workspaceRoot: string): VerificationFailure[] {
  const failures: VerificationFailure[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = line.match(TSC_DIAGNOSTIC_RE);
    if (!match) continue;

    const [, rawFile, lineStr, , code, message] = match;
    const normalizedFile = path.isAbsolute(rawFile)
      ? path.relative(workspaceRoot, rawFile).replace(/\\/g, '/')
      : rawFile.replace(/\\/g, '/').replace(/^\.\//, '');

    failures.push({
      filePath: normalizedFile,
      lineNumber: Number(lineStr),
      problem: `${code}: ${message}`,
      source: 'tsc',
    });
  }

  return failures;
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

export function createTypeScriptGate(config: {
  tsconfigPath: string;
  testCommand?: string;
  timeoutMs: number;
}): VerificationGate {
  return {
    name: 'TypeScript & Test Gate',
    async run(workspaceRoot: string) {
      const localTscBin = path.join(workspaceRoot, 'node_modules', 'typescript', 'bin', 'tsc');
      const hasLocalTsc = await fileExists(localTscBin);
      const command = hasLocalTsc ? process.execPath : 'npx';
      const args = hasLocalTsc
        ? [localTscBin, '--noEmit', '-p', config.tsconfigPath]
        : ['tsc', '--noEmit', '-p', config.tsconfigPath];

      let tscOutput = '';
      try {
        const res = await execFileAsync(command, args, {
          cwd: workspaceRoot,
          timeout: config.timeoutMs,
        });
        tscOutput = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
      } catch (err: any) {
        const combined = `${err?.stdout ?? ''}\n${err?.stderr ?? ''}\n${err?.message ?? ''}`.trim();
        const failures = parseTscDiagnostics(combined, workspaceRoot);
        return {
          success: false,
          failures: failures.length > 0 ? failures : [{ problem: combined.slice(0, 800), source: 'tsc' }],
          rawErrorSummary: combined.slice(0, 1200),
        };
      }

      if (config.testCommand) {
        try {
          await execAsync(config.testCommand, {
            cwd: workspaceRoot,
            timeout: config.timeoutMs,
          });
        } catch (err: any) {
          const combined = `${err?.stdout ?? ''}\n${err?.stderr ?? ''}\n${err?.message ?? ''}`.trim();
          const parsedFailures = parseTestFailurePaths(combined, workspaceRoot);
          return {
            success: false,
            failures:
              parsedFailures.length > 0
                ? parsedFailures
                : [
                    {
                      problem: `Test command failed (${config.testCommand}): ${combined.slice(0, 800)}`,
                      source: 'test',
                    },
                  ],
            rawErrorSummary: combined.slice(0, 1200),
          };
        }
      }

      void tscOutput;
      return { success: true, failures: [] };
    },
  };
}
