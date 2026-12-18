import { CopilotClient, approveAll } from '@github/copilot-sdk';
import { ChatMessage, ToolDefinition } from '../core/hostAdapter';
import { PRESETS } from '../config/presets';
import type { ModelConfig } from '../config/sddConfig';
import { estimateTokens, type CompletionResult } from '../core/telemetry';

export interface CopilotCliProvider {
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
  dispose(): Promise<void>;
}

export function createCopilotCliProvider(
  models: ModelConfig = PRESETS['typescript-node'].models,
  defaultMaxToolIterations = 20,
  providerOptions?: { modelOverride?: string }
): CopilotCliProvider {
  const client = new CopilotClient();

  async function generateCompletionDetailed(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    tier: 'fast' | 'standard' | 'reasoning',
    options?: { maxToolIterations?: number }
  ): Promise<CompletionResult> {
    const modelMap: Record<'fast' | 'standard' | 'reasoning', string> = {
      fast: models.fast,
      standard: models.standard,
      reasoning: models.reasoning,
    };

    const perTierEnv = process.env[`SDD_MODEL_${tier.toUpperCase()}`];
    const override =
      perTierEnv?.trim() ||
      (tier !== 'fast'
        ? providerOptions?.modelOverride || process.env.SDD_MODEL || process.env.COPILOT_MODEL
        : undefined);
    const chosenModel = override?.trim() || modelMap[tier];

    const maxToolCalls = options?.maxToolIterations ?? defaultMaxToolIterations;
    let toolCalls = 0;
    let toolResultInputTokens = 0;

    const systemContent = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');
    const conversationalMessages = messages.filter((m) => m.role !== 'system');

    const session = await client.createSession({
      model: chosenModel,
      onPermissionRequest: approveAll,
      ...(systemContent ? { systemMessage: { mode: 'append' as const, content: systemContent } } : {}),
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
        handler: async (args: unknown) => {
          toolCalls++;
          if (toolCalls > maxToolCalls) {
            throw new Error(`Tool iteration limit exceeded (${maxToolCalls}).`);
          }
          try {
            const out = await t.execute(args);
            const serialized = typeof out === 'string' ? out : JSON.stringify(out);
            toolResultInputTokens += estimateTokens(serialized);
            return out;
          } catch (err: any) {
            const payload = { error: err instanceof Error ? err.message : String(err) };
            toolResultInputTokens += estimateTokens(JSON.stringify(payload));
            return payload;
          }
        },
      })),
    });

    try {
      const prompt = conversationalMessages
        .map((m) => `[${m.role.toUpperCase()}]\n${m.content}`)
        .join('\n\n');
      const result = await session.sendAndWait({ prompt });
      const content = result?.data?.content ?? '';

      return {
        content,
        usage: {
          inputTokens:
            estimateTokens(messages.map((m) => m.content).join('\n')) + toolResultInputTokens,
          outputTokens: estimateTokens(content),
          toolCalls,
          estimated: true,
        },
      };
    } finally {
      await session.destroy().catch(() => {
        // Avoid masking primary error during session cleanup.
      });
    }
  }

  return {
    generateCompletionDetailed,
    async generateCompletion(messages, tools, tier) {
      const res = await generateCompletionDetailed(messages, tools, tier);
      return res.content;
    },
    async dispose() {
      await client.stop().catch(() => {
        // Ignore shutdown errors on exit.
      });
    },
  };
}
