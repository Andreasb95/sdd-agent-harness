import { CopilotClient, approveAll } from '@github/copilot-sdk';
import { ChatMessage, ToolDefinition } from '../core/hostAdapter';
import { PRESETS } from '../config/presets';
import type { ModelConfig } from '../config/sddConfig';

export function createCopilotCliProvider(models: ModelConfig = PRESETS['typescript-node'].models) {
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

    const session = await client.createSession({
      model: modelMap[tier],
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
