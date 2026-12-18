import type { ChatMessage, IdeHostAdapter, ToolDefinition } from './hostAdapter';

export class PipelineAbortedError extends Error {
  constructor(message = 'Workflow aborted by user.') {
    super(message);
    this.name = 'PipelineAbortedError';
  }
}

export function assertNotAborted(adapter: IdeHostAdapter): void {
  if (adapter.signal?.aborted || adapter.isCancelled?.()) {
    throw new PipelineAbortedError();
  }
}

let toolCallCounter = 0;

function summarizeToolArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== 'object') return toolName;
  const obj = args as Record<string, unknown>;
  if (typeof obj.path === 'string') return obj.path;
  if (typeof obj.filePath === 'string') return obj.filePath;
  if (typeof obj.query === 'string') return `search:${obj.query.slice(0, 40)}`;
  if (typeof obj.skillName === 'string') {
    const sub =
      typeof obj.resourcePath === 'string' && obj.resourcePath
        ? obj.resourcePath
        : typeof obj.subPath === 'string' && obj.subPath
          ? obj.subPath
          : '';
    return sub ? `${obj.skillName}/${sub}` : obj.skillName;
  }
  return toolName;
}

export function wrapToolsWithTelemetry(
  adapter: IdeHostAdapter,
  role: string,
  tools: ToolDefinition[],
  packageId?: string
): ToolDefinition[] {
  if (!adapter.onToolActivity && !adapter.signal && !adapter.isCancelled) {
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

export interface CompletionUsage {
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  estimated: boolean;
}

export interface CompletionResult {
  content: string;
  usage?: CompletionUsage;
}

export interface PhaseMetric {
  phase: string;
  tier: 'fast' | 'standard' | 'reasoning';
  inputTokens: number;
  outputTokens: number;
  toolCalls: number;
  durationMs: number;
  estimated: boolean;
}

/**
 * Estimates token count using a lightweight character-based heuristic (~4 chars/token).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export class PipelineTelemetry {
  private readonly metrics: PhaseMetric[] = [];

  record(metric: PhaseMetric): void {
    this.metrics.push(metric);
  }

  getMetrics(): readonly PhaseMetric[] {
    return this.metrics;
  }

  totalTokens(): number {
    return this.metrics.reduce((sum, m) => sum + m.inputTokens + m.outputTokens, 0);
  }

  totalToolCalls(): number {
    return this.metrics.reduce((sum, m) => sum + m.toolCalls, 0);
  }

  totalDurationMs(): number {
    return this.metrics.reduce((sum, m) => sum + m.durationMs, 0);
  }

  assertWithinBudget(maxTotalTokens?: number): void {
    if (maxTotalTokens === undefined) return;
    const used = this.totalTokens();
    if (used > maxTotalTokens) {
      throw new Error(
        `Token budget exceeded: used ${used} estimated tokens, limit is ${maxTotalTokens}.`
      );
    }
  }

  formatSummaryMarkdown(): string {
    if (this.metrics.length === 0) {
      return '';
    }

    const lines: string[] = [
      '### 📊 Pipeline Telemetry',
      '| Phase | Tier | Input tokens | Output tokens | Tool calls | Duration |',
      '| :--- | :--- | ---: | ---: | ---: | ---: |',
    ];

    for (const m of this.metrics) {
      const prefix = m.estimated ? '~' : '';
      lines.push(
        `| ${m.phase} | ${m.tier} | ${prefix}${m.inputTokens} | ${prefix}${m.outputTokens} | ${m.toolCalls} | ${m.durationMs}ms |`
      );
    }

    const totalIn = this.metrics.reduce((sum, m) => sum + m.inputTokens, 0);
    const totalOut = this.metrics.reduce((sum, m) => sum + m.outputTokens, 0);
    const anyEstimated = this.metrics.some((m) => m.estimated);
    const prefix = anyEstimated ? '~' : '';
    lines.push(
      `| **Total** | — | **${prefix}${totalIn}** | **${prefix}${totalOut}** | **${this.totalToolCalls()}** | **${this.totalDurationMs()}ms** |`
    );

    return `\n${lines.join('\n')}\n`;
  }
}

export function isTransientApiError(err: unknown): boolean {
  if (err instanceof PipelineAbortedError) return false;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code).toLowerCase() : '';
  const status =
    err && typeof err === 'object' && 'status' in err ? Number((err as { status?: unknown }).status) : NaN;

  if ([429, 502, 503, 504, 529].includes(status)) return true;
  if (['econnreset', 'etimedout', 'eai_again', 'epipe'].includes(code)) return true;

  return /(429|rate.?limit|too many requests|502|503|504|529|overloaded|econnreset|etimedout|eai_again|fetch failed|temporarily unavailable)/i.test(
    msg
  );
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function invokeAdapterCompletion(
  adapter: IdeHostAdapter,
  phase: string,
  messages: ChatMessage[],
  tools: ToolDefinition[],
  tier: 'fast' | 'standard' | 'reasoning',
  options?: {
    maxToolIterations?: number;
    telemetry?: PipelineTelemetry;
    maxTotalEstimatedTokens?: number;
    maxTransientRetries?: number;
    retryBaseDelayMs?: number;
  }
): Promise<string> {
  assertNotAborted(adapter);

  const maxTransientRetries = options?.maxTransientRetries ?? 2;
  const retryBaseDelayMs = options?.retryBaseDelayMs ?? 500;

  const start = Date.now();
  let content = '';
  let usage: CompletionUsage | undefined;

  for (let retry = 0; ; retry++) {
    assertNotAborted(adapter);
    try {
      if (adapter.generateCompletionDetailed) {
        const res = await adapter.generateCompletionDetailed(messages, tools, tier, {
          maxToolIterations: options?.maxToolIterations,
        });
        content = res.content;
        usage = res.usage;
      } else {
        content = await adapter.generateCompletion(messages, tools, tier);
      }
      break;
    } catch (err: unknown) {
      if (retry >= maxTransientRetries || !isTransientApiError(err)) {
        throw err;
      }
      const delayMs = retryBaseDelayMs * 2 ** retry;
      adapter.reportProgress(
        `⏳ Transient API error in ${phase} — retrying (${retry + 1}/${maxTransientRetries}) in ${delayMs}ms...`
      );
      await sleep(delayMs);
    }
  }

  assertNotAborted(adapter);

  const durationMs = Date.now() - start;
  const resolvedUsage: CompletionUsage = usage ?? {
    inputTokens: estimateTokens(messages.map((m) => m.content).join('\n')),
    outputTokens: estimateTokens(content),
    toolCalls: 0,
    estimated: true,
  };

  if (options?.telemetry) {
    options.telemetry.record({
      phase,
      tier,
      inputTokens: resolvedUsage.inputTokens,
      outputTokens: resolvedUsage.outputTokens,
      toolCalls: resolvedUsage.toolCalls,
      durationMs,
      estimated: resolvedUsage.estimated,
    });
    options.telemetry.assertWithinBudget(options.maxTotalEstimatedTokens);
  }

  return content;
}
