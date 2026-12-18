import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseFilePathsFromOutput } from './outputParser';
import type { VerificationGate } from './verificationGate';

const execFileAsync = promisify(execFile);

export function createCommandGate(config: {
  command: string;
  args: string[];
  timeoutMs: number;
}): VerificationGate {
  return {
    name: `Command Gate (${config.command})`,
    async run(workspaceRoot: string) {
      try {
        await execFileAsync(config.command, config.args, {
          cwd: workspaceRoot,
          timeout: config.timeoutMs,
          shell: process.platform === 'win32' && !config.command.includes(' ') && !config.command.includes('\\'),
        });
        return { success: true, failures: [] };
      } catch (err: any) {
        const combined = `${err?.stdout ?? ''}\n${err?.stderr ?? ''}\n${err?.message ?? ''}`.trim();
        const parsedFailures = parseFilePathsFromOutput(combined, workspaceRoot, 'command');
        return {
          success: false,
          failures:
            parsedFailures.length > 0
              ? parsedFailures
              : [
                  {
                    problem: `Command "${config.command} ${config.args.join(' ')}" failed: ${combined.slice(0, 800)}`,
                    source: 'command',
                  },
                ],
          rawErrorSummary: combined.slice(0, 1200),
        };
      }
    },
  };
}
