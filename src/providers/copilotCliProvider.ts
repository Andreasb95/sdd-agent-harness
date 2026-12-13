import { CopilotClient, approveAll } from '@github/copilot-sdk';
import { ChatMessage, ToolDefinition } from '../core/hostAdapter';
import { PRESETS } from '../config/presets';
import type { ModelConfig } from '../config/sddConfig';

export function createCopilotCliProvider(
  models: ModelConfig = PRESETS['typescript-node'].models,
  options?: { modelOverride?: string }
) {
  const client = new CopilotClient();

  return async function generateCompletion(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    tier: 'fast' | 'standard' | 'reasoning'
  ): Promise<string> {
    const modelMap: Record<'fast' | 'standard' | 'reasoning', string> = {
      fast: models.fast,
      standard: models.standard,
      reasoning: models.reasoning,
    };

    const perTierEnv = process.env[`SDD_MODEL_${tier.toUpperCase()}`];
    const override =
      perTierEnv?.trim() ||
      (tier !== 'fast' ? options?.modelOverride || process.env.SDD_MODEL || process.env.COPILOT_MODEL : undefined);
    const chosenModel = override?.trim() || modelMap[tier];

    const session = await client.createSession({
      model: chosenModel,
      onPermissionRequest: approveAll,
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
        handler: async (args: unknown) => t.execute(args),
      })),
    });

    const prompt = messages.map((m) => `[${m.role.toUpperCase()}]\n${m.content}`).join('\n\n');
    const result = await session.sendAndWait({ prompt });
    await session.destroy();
    return result?.data?.content ?? '';
  };
}
