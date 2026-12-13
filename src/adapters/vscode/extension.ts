import * as vscode from 'vscode';
import { loadSddConfig } from '../../config/sddConfig';
import { ChatMessage, IdeHostAdapter, ToolDefinition } from '../../core/hostAdapter';
import { runFullSDDPipeline } from '../../core/sddOrchestrator';

const PIPELINE_TOOL_NAME = 'sdd-agent-harness_runPipeline';
const PIPELINE_COMMAND_ID = 'sdd-agent-harness.runPipeline';

export interface RunPipelineToolInput {
  prompt: string;
  configPath?: string;
}

interface VsCodeAdapterOptions {
  configPath?: string;
  toolInvocationToken?: vscode.ChatParticipantToolToken;
  progressReporter?: vscode.Progress<{ message?: string }>;
}

async function createVsCodeHostAdapter(
  workspaceRoot: string,
  outputChannel: vscode.OutputChannel,
  options: VsCodeAdapterOptions,
  token: vscode.CancellationToken
): Promise<IdeHostAdapter & { getTranscript(): string }> {
  const sddConfig = await loadSddConfig(workspaceRoot, options.configPath);
  const transcriptChunks: string[] = [];

  return {
    workspaceRoot,
    configPath: options.configPath,
    getTranscript: () => transcriptChunks.join(''),
    streamText: (md: string) => {
      transcriptChunks.push(md);
      outputChannel.append(md);
    },
    reportProgress: (status: string) => {
      outputChannel.appendLine(`\n[Status] ${status}`);
      options.progressReporter?.report({ message: status });
    },
    requestApproval: async (title, description) => {
      const choice = await vscode.window.showInformationMessage(
        `${title}: ${description}`,
        { modal: true },
        'Approve'
      );
      return choice === 'Approve';
    },
    getExternalTools: () =>
      vscode.lm.tools
        .filter((t) => t.name !== PIPELINE_TOOL_NAME)
        .map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: (t.inputSchema as Record<string, unknown>) ?? {},
          execute: async (args) => {
            const res = await vscode.lm.invokeTool(
              t.name,
              { input: args as object, toolInvocationToken: options.toolInvocationToken },
              token
            );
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
          const out = tool ? await tool.execute(call.input) : { error: `Unknown tool: ${call.name}` };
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
}

export function activate(context: vscode.ExtensionContext) {
  const outputChannel = vscode.window.createOutputChannel('SDD Agent Harness');

  const lmTool = vscode.lm.registerTool<RunPipelineToolInput>(PIPELINE_TOOL_NAME, {
    prepareInvocation: async (options) => ({
      invocationMessage: `Running SDD swarm pipeline: ${options.input.prompt.slice(0, 80)}`,
    }),
    invoke: async (options, token) => {
      const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      if (!workspaceRoot) {
        throw new Error('Please open a workspace folder first.');
      }

      outputChannel.show(true);
      outputChannel.appendLine(`\n=== SDD Swarm Pipeline Started ===`);
      outputChannel.appendLine(`Prompt: ${options.input.prompt}`);

      const adapter = await createVsCodeHostAdapter(
        workspaceRoot,
        outputChannel,
        {
          configPath: options.input.configPath,
          toolInvocationToken: options.toolInvocationToken,
        },
        token
      );

      await runFullSDDPipeline(options.input.prompt, adapter);
      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(adapter.getTranscript() || 'SDD swarm pipeline completed.'),
      ]);
    },
  });

  const runCommand = vscode.commands.registerCommand(PIPELINE_COMMAND_ID, async () => {
    const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRoot) {
      vscode.window.showErrorMessage('Please open a workspace folder first.');
      return;
    }

    const prompt = await vscode.window.showInputBox({
      title: 'SDD: Run Swarm Pipeline',
      prompt: 'Describe the feature or engineering task you want the swarm to implement:',
      ignoreFocusOut: true,
    });
    if (!prompt || !prompt.trim()) {
      return;
    }

    outputChannel.show(true);
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'SDD Agent Harness',
        cancellable: true,
      },
      async (progress, token) => {
        const adapter = await createVsCodeHostAdapter(
          workspaceRoot,
          outputChannel,
          { progressReporter: progress },
          token
        );
        await runFullSDDPipeline(prompt.trim(), adapter);
      }
    );
  });

  context.subscriptions.push(outputChannel, lmTool, runCommand);
}

export function deactivate() {}
