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

export interface IdeHostAdapter {
  workspaceRoot: string;
  configPath?: string;
  streamText(markdown: string): void;
  reportProgress(status: string): void;
  requestApproval(title: string, description: string): Promise<boolean>;
  generateCompletion(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    tier: 'fast' | 'standard' | 'reasoning'
  ): Promise<string>;
  getExternalTools?(): ToolDefinition[];
}
