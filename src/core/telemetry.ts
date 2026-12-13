import { IdeHostAdapter, ToolDefinition } from './hostAdapter';

export class PipelineAbortedError extends Error {
  constructor(message = 'Workflow aborted by user.') {
    super(message);
    this.name = 'PipelineAbortedError';
  }
}

export function assertNotAborted(adapter: IdeHostAdapter): void {
  if (adapter.signal?.aborted) {
    throw new PipelineAbortedError();
  }
}

let toolCallCounter = 0;

function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== 'object') return toolName;
  const obj = args as Record<string, unknown>;
  if (typeof obj.path === 'string') return obj.path;
  if (typeof obj.filePath === 'string') return obj.filePath;
  if (typeof obj.skillName === 'string') {
    return typeof obj.subPath === 'string' && obj.subPath ? `${obj.skillName}/${obj.subPath}` : obj.skillName;
  }
  return toolName;
}

export function wrapToolsWithTelemetry(
  adapter: IdeHostAdapter,
  role: string,
  tools: ToolDefinition[],
  packageId?: string
): ToolDefinition[] {
  if (!adapter.onToolActivity && !adapter.signal) {
    return tools;
  }

  return tools.map((tool) => ({
    ...tool,
    execute: async (args: unknown) => {
      assertNotAborted(adapter);
      const id = `tool-${++toolCallCounter}`;
      const summary = summarizeToolArgs(tool.name, args);
      const start = Date.now();
      adapter.onToolActivity?.({
        id,
        role,
        packageId,
        toolName: tool.name,
        summary,
        status: 'running',
        timestamp: new Date().toISOString(),
      });

      try {
        const result = await tool.execute(args);
        adapter.onToolActivity?.({
          id,
          role,
          packageId,
          toolName: tool.name,
          summary,
          status: 'done',
          durationMs: Date.now() - start,
          timestamp: new Date().toISOString(),
        });
        return result;
      } catch (err: unknown) {
        adapter.onToolActivity?.({
          id,
          role,
          packageId,
          toolName: tool.name,
          summary,
          status: 'error',
          durationMs: Date.now() - start,
          timestamp: new Date().toISOString(),
        });
        throw err;
      }
    },
  }));
}
