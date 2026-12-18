import * as readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { IdeHostAdapter, ChatMessage, ToolDefinition } from '../../core/hostAdapter';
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
    public readonly config?: SddConfig
  ) {}

  streamText(markdown: string): void {
    process.stdout.write(markdown);
  }

  reportProgress(status: string): void {
    console.log(`\n\x1b[36m${status}\x1b[0m`);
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
