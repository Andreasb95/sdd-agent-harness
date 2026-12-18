import { exec, execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { parseFilePathsFromOutput } from './outputParser';
import type { VerificationFailure, VerificationGate } from './verificationGate';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const TSC_DIAGNOSTIC_RE = /^(.+?)\((\d+),(\d+)\):\s+error\s+(TS\d+):\s+(.+)$/;

/**
 * Extracts normalized workspace-relative file paths from test runner / stack-trace output.
 */
export function parseTestFailurePaths(output: string, workspaceRoot: string): VerificationFailure[] {
  return parseFilePathsFromOutput(output, workspaceRoot, 'test');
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
