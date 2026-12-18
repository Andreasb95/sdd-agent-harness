import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  IdeHostAdapter,
  ChatMessage,
  ReviewGateResult,
  ToolActivityUpdate,
  ToolDefinition,
} from '../../core/hostAdapter';
import type { SddConfig } from '../../config/sddConfig';
import type { CompletionResult } from '../../core/telemetry';

export interface CliLlmClient {
  generateCompletion(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    tier: 'fast' | 'standard' | 'reasoning'
  ): Promise<string>;
  generateCompletionDetailed(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    tier: 'fast' | 'standard' | 'reasoning',
    options?: { maxToolIterations?: number }
  ): Promise<CompletionResult>;
}

export class CliHostAdapter implements IdeHostAdapter {
  constructor(
    public readonly workspaceRoot: string,
    public readonly configPath: string | undefined,
    private readonly autoApprove: boolean,
    private readonly llmClient: CliLlmClient,
    public readonly config?: SddConfig,
    public readonly resume?: boolean
  ) {}

  streamText(markdown: string): void {
    process.stdout.write(markdown);
  }

  reportProgress(status: string): void {
    console.log(`\n\x1b[36m${status}\x1b[0m`);
  }

  onToolActivity(activity: ToolActivityUpdate): void {
    const scope = activity.packageId ? `${activity.role}:${activity.packageId}` : activity.role;
    if (activity.status === 'running') {
      console.log(`\x1b[90m  -> [${scope}] ${activity.toolName} (${activity.summary})\x1b[0m`);
    } else if (activity.status === 'error') {
      console.log(`\x1b[31m  ✖ [${scope}] ${activity.toolName} failed (${activity.durationMs ?? 0}ms)\x1b[0m`);
    }
  }

  async requestApproval(title: string, description: string): Promise<boolean> {
    if (this.autoApprove) {
      console.log(`\n\x1b[33m⚡ [Auto-Approved] ${title}\x1b[0m`);
      return true;
    }
    const rl = readline.createInterface({ input, output });
    try {
      console.log(`\n\x1b[33m🛑 ${title}: ${description}\x1b[0m`);
      const ans = await rl.question('Continue? (y/N): ');
      return ['y', 'yes'].includes(ans.trim().toLowerCase());
    } finally {
      rl.close();
    }
  }

  async requestReviewGate(title: string, description: string): Promise<ReviewGateResult> {
    if (this.autoApprove) {
      console.log(`\n\x1b[33m⚡ [Auto-Approved] ${title}\x1b[0m`);
      return { action: 'approve' };
    }
    const rl = readline.createInterface({ input, output });
    try {
      console.log(`\n\x1b[33m🛑 ${title}: ${description}\x1b[0m`);
      const ans = (await rl.question('Approve (y) / Revise with feedback (r) / Cancel (N): '))
        .trim()
        .toLowerCase();

      if (ans === 'y' || ans === 'yes') {
        return { action: 'approve' };
      }
      if (ans === 'r' || ans === 'revise') {
        const feedback = (await rl.question('Feedback for Architect: ')).trim();
        if (!feedback) return { action: 'cancel' };
        return { action: 'revise', feedback };
      }
      return { action: 'cancel' };
    } finally {
      rl.close();
    }
  }

  generateCompletion(messages: ChatMessage[], tools: ToolDefinition[], tier: 'fast' | 'standard' | 'reasoning') {
    return this.llmClient.generateCompletion(messages, tools, tier);
  }

  generateCompletionDetailed(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    tier: 'fast' | 'standard' | 'reasoning',
    options?: { maxToolIterations?: number }
  ): Promise<CompletionResult> {
    return this.llmClient.generateCompletionDetailed(messages, tools, tier, options);
  }
}
