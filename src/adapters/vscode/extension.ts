import * as vscode from 'vscode';
import { loadSddConfig } from '../../config/sddConfig';
import {
  ChatMessage,
  IdeHostAdapter,
  ReviewGateResult,
  ToolActivityUpdate,
  ToolDefinition,
} from '../../core/hostAdapter';
import { runFullSDDPipeline } from '../../core/sddOrchestrator';
import { estimateTokens, type CompletionResult } from '../../core/telemetry';

const PIPELINE_TOOL_NAME = 'sdd-agent-harness_runPipeline';
const PIPELINE_COMMAND_ID = 'sdd-agent-harness.runPipeline';
const MAX_CHAT_TOOL_RETURN_CHARS = 12_000;

const READ_ONLY_TOOLS = new Set([
  'read_project_file',
  'search_project_files',
  'list_project_files',
  'load_skill',
]);

export interface RunPipelineToolInput {
  prompt: string;
  configPath?: string;
}

interface VsCodeAdapterOptions {
  configPath?: string;
  toolInvocationToken?: vscode.ChatParticipantToolToken;
  progressReporter?: vscode.Progress<{ message?: string }>;
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

async function countMessagesTokens(
  model: vscode.LanguageModelChat,
  messages: vscode.LanguageModelChatMessage[],
  token: vscode.CancellationToken
): Promise<number> {
  try {
    const counts = await Promise.all(messages.map((msg) => model.countTokens(msg, token)));
    return counts.reduce((sum, count) => sum + count, 0);
  } catch {
    let chars = 0;
    for (const msg of messages) {
      for (const part of msg.content) {
        if (part instanceof vscode.LanguageModelTextPart) {
          chars += part.value.length;
        } else if (part instanceof vscode.LanguageModelToolResultPart) {
          for (const inner of part.content) {
            if (inner instanceof vscode.LanguageModelTextPart) {
              chars += inner.value.length;
            }
          }
        }
      }
    }
    return Math.ceil(chars / 4);
  }
}

async function createVsCodeHostAdapter(
  workspaceRoot: string,
  outputChannel: vscode.OutputChannel,
  options: VsCodeAdapterOptions,
  token: vscode.CancellationToken
): Promise<IdeHostAdapter & { getTranscript(): string }> {
  const sddConfig = await loadSddConfig(workspaceRoot, options.configPath);
  const transcriptChunks: string[] = [];

  async function generateCompletionDetailed(
    messages: ChatMessage[],
    tools: ToolDefinition[],
    tier: 'fast' | 'standard' | 'reasoning',
    callOptions?: { maxToolIterations?: number }
  ): Promise<CompletionResult> {
    const family = sddConfig.models[tier];
    const [model] = await vscode.lm.selectChatModels({ vendor: 'copilot', family });
    const activeModel = model ?? (await vscode.lm.selectChatModels({ vendor: 'copilot' }))[0];
    if (!activeModel) throw new Error('No Copilot model available.');

    const lmMessages: vscode.LanguageModelChatMessage[] = messages.map((m) =>
      m.role === 'assistant'
        ? vscode.LanguageModelChatMessage.Assistant(m.content)
        : vscode.LanguageModelChatMessage.User(m.content)
    );

    const lmTools: vscode.LanguageModelChatTool[] = tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));

    const maxIterations = callOptions?.maxToolIterations ?? sddConfig.limits.maxToolIterations;
    // Track prior read_project_file tool results per file so stale/overlapping contents can be compacted before resending.
    const priorReadEntries = new Map<
      string,
      Array<{ msgIndex: number; partIndex: number; callId: string; startLine?: number; endLine?: number }>
    >();
    let cumulativeInputTokens = 0;
    let cumulativeOutputTokens = 0;
    let toolCalls = 0;

    const rangesOverlap = (
      aStart: number | undefined,
      aEnd: number | undefined,
      bStart: number | undefined,
      bEnd: number | undefined
    ): boolean => {
      const s1 = aStart ?? 1;
      const e1 = aEnd ?? Number.POSITIVE_INFINITY;
      const s2 = bStart ?? 1;
      const e2 = bEnd ?? Number.POSITIVE_INFINITY;
      return s1 <= e2 && s2 <= e1;
    };

    const compactPriorReads = (
      filePath: string,
      range?: { startLine?: number; endLine?: number }
    ) => {
      const normalized = normalizePosix(filePath);
      const entries = priorReadEntries.get(normalized);
      if (!entries || entries.length === 0) return;

      const remainingEntries: typeof entries = [];
      for (const entry of entries) {
        const shouldCompact =
          !range || rangesOverlap(entry.startLine, entry.endLine, range.startLine, range.endLine);
        if (!shouldCompact) {
          remainingEntries.push(entry);
          continue;
        }
        const msg = lmMessages[entry.msgIndex];
        if (!msg) continue;
        const clonedParts: Array<
          vscode.LanguageModelTextPart | vscode.LanguageModelToolResultPart | vscode.LanguageModelDataPart
        > = [];
        for (let idx = 0; idx < msg.content.length; idx++) {
          const part = msg.content[idx];
          if (idx === entry.partIndex && part instanceof vscode.LanguageModelToolResultPart) {
            clonedParts.push(
              new vscode.LanguageModelToolResultPart(entry.callId, [
                new vscode.LanguageModelTextPart(`[Superseded by newer read/edit of ${normalized}]`),
              ])
            );
          } else if (
            part instanceof vscode.LanguageModelTextPart ||
            part instanceof vscode.LanguageModelToolResultPart ||
            part instanceof vscode.LanguageModelDataPart
          ) {
            clonedParts.push(part);
          }
        }
        lmMessages[entry.msgIndex] = vscode.LanguageModelChatMessage.User(clonedParts);
      }

      if (remainingEntries.length > 0) {
        priorReadEntries.set(normalized, remainingEntries);
      } else {
        priorReadEntries.delete(normalized);
      }
    };

    for (let iteration = 0; iteration < maxIterations; iteration++) {
      if (token.isCancellationRequested) {
        throw new Error('Operation cancelled by user.');
      }

      cumulativeInputTokens += await countMessagesTokens(activeModel, lmMessages, token);

      const response = await activeModel.sendRequest(lmMessages, { tools: lmTools }, token);
      let text = '';
      const calls: vscode.LanguageModelToolCallPart[] = [];

      for await (const part of response.stream) {
        if (part instanceof vscode.LanguageModelTextPart) text += part.value;
        else if (part instanceof vscode.LanguageModelToolCallPart) calls.push(part);
      }

      cumulativeOutputTokens += estimateTokens(text);

      if (calls.length === 0) {
        return {
          content: text,
          usage: {
            inputTokens: cumulativeInputTokens,
            outputTokens: cumulativeOutputTokens,
            toolCalls,
            estimated: true,
          },
        };
      }

      lmMessages.push(vscode.LanguageModelChatMessage.Assistant(calls));

      const executeCall = async (call: vscode.LanguageModelToolCallPart) => {
        if (token.isCancellationRequested) {
          throw new Error('Operation cancelled by user.');
        }

        const tool = tools.find((t) => t.name === call.name);
        let out: unknown;
        if (!tool) {
          out = { error: `Unknown tool: ${call.name}` };
        } else {
          try {
            out = await tool.execute(call.input);
          } catch (err: any) {
            out = { error: err instanceof Error ? err.message : String(err) };
          }
        }
        return { call, serialized: typeof out === 'string' ? out : JSON.stringify(out) };
      };

      const allReadOnly = calls.length > 1 && calls.every((c) => READ_ONLY_TOOLS.has(c.name));
      const executed = allReadOnly
        ? await Promise.all(calls.map(executeCall))
        : [];

      if (!allReadOnly) {
        for (const call of calls) {
          executed.push(await executeCall(call));
        }
      }

      toolCalls += executed.length;
      const results: vscode.LanguageModelToolResultPart[] = [];
      const newMsgIndex = lmMessages.length;

      for (let partIndex = 0; partIndex < executed.length; partIndex++) {
        const { call, serialized } = executed[partIndex];
        const inputObj =
          call.input && typeof call.input === 'object' ? (call.input as Record<string, unknown>) : undefined;
        const relFile = typeof inputObj?.filePath === 'string' ? inputObj.filePath : undefined;

        if (relFile && (call.name === 'read_project_file' || call.name === 'edit_project_file' || call.name === 'write_project_file')) {
          const startLine = typeof inputObj?.startLine === 'number' ? inputObj.startLine : undefined;
          const endLine = typeof inputObj?.endLine === 'number' ? inputObj.endLine : undefined;
          compactPriorReads(
            relFile,
            call.name === 'read_project_file' ? { startLine, endLine } : undefined
          );
          if (call.name === 'read_project_file') {
            const normalized = normalizePosix(relFile);
            priorReadEntries.set(normalized, [
              ...(priorReadEntries.get(normalized) ?? []),
              { msgIndex: newMsgIndex, partIndex, callId: call.callId, startLine, endLine },
            ]);
          }
        }

        results.push(
          new vscode.LanguageModelToolResultPart(call.callId, [
            new vscode.LanguageModelTextPart(serialized),
          ])
        );
      }

      lmMessages.push(vscode.LanguageModelChatMessage.User(results));
    }

    throw new Error(`Tool iteration limit exceeded (${maxIterations}).`);
  }

  return {
    workspaceRoot,
    configPath: options.configPath,
    config: sddConfig,
    isCancelled: () => token.isCancellationRequested,
    getTranscript: () => transcriptChunks.join(''),
    streamText: (md: string) => {
      transcriptChunks.push(md);
      outputChannel.append(md);
    },
    reportProgress: (status: string) => {
      outputChannel.appendLine(`\n[Status] ${status}`);
      options.progressReporter?.report({ message: status });
    },
    onToolActivity: (activity: ToolActivityUpdate) => {
      const scope = activity.packageId ? `${activity.role}:${activity.packageId}` : activity.role;
      if (activity.status === 'running') {
        const msg = `[${scope}] ${activity.toolName} (${activity.summary})`;
        outputChannel.appendLine(`  -> ${msg}`);
        options.progressReporter?.report({ message: msg });
      } else if (activity.status === 'error') {
        outputChannel.appendLine(`  ✖ [${scope}] ${activity.toolName} failed (${activity.durationMs ?? 0}ms)`);
      }
    },
    requestApproval: async (title, description) => {
      const choice = await vscode.window.showInformationMessage(
        `${title}: ${description}`,
        { modal: true },
        'Approve'
      );
      return choice === 'Approve';
    },
    requestReviewGate: async (title, description): Promise<ReviewGateResult> => {
      const choice = await vscode.window.showInformationMessage(
        `${title}: ${description}`,
        { modal: true },
        'Approve',
        'Revise with Feedback'
      );

      if (choice === 'Approve') {
        return { action: 'approve' };
      }

      if (choice === 'Revise with Feedback') {
        const feedback = await vscode.window.showInputBox({
          title: 'Revise SwarmPlan',
          prompt: 'Describe what the Architect should change:',
          ignoreFocusOut: true,
        });
        if (!feedback || !feedback.trim()) {
          return { action: 'cancel' };
        }
        return { action: 'revise', feedback: feedback.trim() };
      }

      return { action: 'cancel' };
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
    generateCompletionDetailed,
    generateCompletion: async (messages, tools, tier) => {
      const res = await generateCompletionDetailed(messages, tools, tier);
      return res.content;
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
      const transcript = adapter.getTranscript() || 'SDD swarm pipeline completed.';
      const compactReturn =
        transcript.length > MAX_CHAT_TOOL_RETURN_CHARS
          ? `${transcript.slice(0, MAX_CHAT_TOOL_RETURN_CHARS)}\n\n... [truncated; see "SDD Agent Harness" Output Channel for full log]`
          : transcript;

      return new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart(compactReturn),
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
