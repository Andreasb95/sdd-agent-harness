import type { SddConfig } from '../config/sddConfig';
import type { CompletionResult } from './telemetry';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (args: unknown) => Promise<unknown>;
}

export interface ReviewGateResult {
  action: 'approve' | 'revise' | 'cancel';
  feedback?: string;
}

export interface ToolActivityUpdate {
  id: string;
  role: string;
  packageId?: string;
  toolName: string;
  summary: string;
  status: 'running' | 'done' | 'error';
  durationMs?: number;
  timestamp: string;
}

export interface IdeHostAdapter {
  workspaceRoot: string;
  configPath?: string;
  config?: SddConfig;
  resume?: boolean;
  signal?: AbortSignal;
  streamText(markdown: string): void;
  reportProgress(status: string): void;
  onToolActivity?(activity: ToolActivityUpdate): void;
  requestApproval(title: string, description: string): Promise<boolean>;
  requestReviewGate?(title: string, description: string): Promise<ReviewGateResult>;
  isCancelled?(): boolean;
  generateCompletion(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    tier: 'fast' | 'standard' | 'reasoning'
  ): Promise<string>;
  generateCompletionDetailed?(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    tier: 'fast' | 'standard' | 'reasoning',
    options?: { maxToolIterations?: number }
  ): Promise<CompletionResult>;
  getExternalTools?(): ToolDefinition[];
}
