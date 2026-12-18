import * as path from 'node:path';
import type { VerificationFailure } from './verificationGate';

const PYTHON_TRACEBACK_RE = /File\s+"([^"]+)",\s+line\s+(\d+)/g;
const GENERIC_PATH_LINE_RE =
  /(?:file:\/\/\/?([A-Za-z]:\/[^\s:()]+|\/[^\s:()]+)|\(?([A-Za-z0-9_./\\-]+\.(?:[cm]?[jt]sx?|py|go|rs|java|cs|rb|php|cls|trigger|json)):(\d+)(?::\d+)?\)?)/g;

function normalizeWorkspacePath(rawCandidate: string, root: string): string | null {
  let candidate = decodeURIComponent(rawCandidate).replace(/\\/g, '/');
  if (!candidate || candidate.includes('node_modules/') || candidate.startsWith('node:')) {
    return null;
  }

  let relPath = candidate;
  if (path.isAbsolute(candidate) || /^[A-Za-z]:\//.test(candidate)) {
    const computed = path.relative(root, path.resolve(candidate));
    if (computed.startsWith('..') || path.isAbsolute(computed)) {
      return null;
    }
    relPath = computed.replace(/\\/g, '/');
  } else {
    relPath = candidate.replace(/^\.\//, '');
  }

  if (relPath.startsWith('dist/') || relPath.startsWith('..')) {
    return null;
  }

  return relPath;
}

/**
 * Extracts normalized workspace-relative file paths and line numbers from test, compiler, or command output.
 * Supports Node/TS/JS stack traces, Python tracebacks, Go/Rust/Java/Apex file:line diagnostics, and file:// URLs.
 */
export function parseFilePathsFromOutput(
  output: string,
  workspaceRoot: string,
  source = 'command'
): VerificationFailure[] {
  const root = path.resolve(workspaceRoot);
  const seen = new Set<string>();
  const failures: VerificationFailure[] = [];

  const record = (rawPath: string, lineStr: string | undefined, line: string) => {
    const relPath = normalizeWorkspacePath(rawPath, root);
    if (!relPath) return;

    const lineNumber = lineStr ? Number(lineStr) : undefined;
    const key = `${relPath}:${lineNumber ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);

    failures.push({
      filePath: relPath,
      lineNumber,
      problem: line.slice(0, 300),
      source,
    });
  };

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    PYTHON_TRACEBACK_RE.lastIndex = 0;
    let pyMatch: RegExpExecArray | null;
    while ((pyMatch = PYTHON_TRACEBACK_RE.exec(line)) !== null) {
      record(pyMatch[1], pyMatch[2], line);
    }

    GENERIC_PATH_LINE_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = GENERIC_PATH_LINE_RE.exec(line)) !== null) {
      const candidate = match[1] ?? match[2] ?? '';
      record(candidate, match[3], line);
    }
  }

  return failures;
}
