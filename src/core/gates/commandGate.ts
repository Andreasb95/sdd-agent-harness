import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
          shell: true,
        });
        return { success: true, failures: [] };
      } catch (err: any) {
        const combined = `${err?.stdout ?? ''}\n${err?.stderr ?? ''}\n${err?.message ?? ''}`.trim();
        return {
          success: false,
          failures: [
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
