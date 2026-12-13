import * as vscode from 'vscode';
import { IdeHostAdapter, ChatMessage, ToolDefinition } from '../../core/hostAdapter';
import { loadSddConfig } from '../../config/sddConfig';
import { runFullSDDPipeline } from '../../core/sddOrchestrator';

export function activate(context: vscode.ExtensionContext) {
  const participant = vscode.chat.createChatParticipant('sdd-agent-harness.sdd', async (request, _ctx, stream, token) => {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
      stream.markdown('Please open a workspace folder first.');
      return;
    }

    const sddConfig = await loadSddConfig(workspaceRoot);

    const adapter: IdeHostAdapter = {
      workspaceRoot,
      streamText: (md) => stream.markdown(md),
      reportProgress: (status) => stream.progress(status),
      requestApproval: async () => true, // Can be extended with vscode.commands + stream.button
      getExternalTools: () =>
        vscode.lm.tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: (t.inputSchema as Record<string, unknown>) ?? {},
          execute: async (args) => {
            const res = await vscode.lm.invokeTool(t.name, { input: args as object, toolInvocationToken: undefined }, token);
            return res.content;
          },
        })),
      generateCompletion: async (messages: ChatMessage[], tools: ToolDefinition[], tier) => {
        const family = sddConfig.models[tier];
        const [model] = await vscode.lm.selectChatModels({ vendor: 'copilot', family });
        const activeModel = model ?? (await vscode.lm.selectChatModels({ vendor: 'copilot' }))[0];
        if (!activeModel) throw new Error('No Copilot model available.');

        const lmMessages = messages.map((m) =>
          m.role === 'assistant'
            ? vscode.LanguageModelChatMessage.Assistant(m.content)
            : vscode.LanguageModelChatMessage.User(m.content)
        );

        const lmTools: vscode.LanguageModelChatTool[] = tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }));

        while (true) {
          const response = await activeModel.sendRequest(lmMessages, { tools: lmTools }, token);
          let text = '';
          const calls: vscode.LanguageModelToolCallPart[] = [];

          for await (const part of response.stream) {
            if (part instanceof vscode.LanguageModelTextPart) text += part.value;
            else if (part instanceof vscode.LanguageModelToolCallPart) calls.push(part);
          }

          if (calls.length === 0) return text;

          lmMessages.push(vscode.LanguageModelChatMessage.Assistant(calls));
          const results: vscode.LanguageModelToolResultPart[] = [];

          for (const call of calls) {
            const tool = tools.find((t) => t.name === call.name);
            const out = tool ? await tool.execute(call.input) : { error: 'Unknown tool' };
            results.push(
              new vscode.LanguageModelToolResultPart(call.callId, [
                new vscode.LanguageModelTextPart(typeof out === 'string' ? out : JSON.stringify(out)),
              ])
            );
          }
          lmMessages.push(vscode.LanguageModelChatMessage.User(results));
        }
      },
    };

    await runFullSDDPipeline(request.prompt, adapter);
  });

  context.subscriptions.push(participant);
}

export function deactivate() {}
