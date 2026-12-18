import { ComplexityLevel, WorkPackage } from '../config/schemas/swarmPlan';
import { IdeHostAdapter, ChatMessage } from './hostAdapter';
import { RolePolicy, isToolAllowed, resolveEffectiveTier } from '../config/agentPolicies';
import type { LimitsConfig } from '../config/sddConfig';
import { createScopedTools } from '../tools/scopedFileTools';
import {
  assertNotAborted,
  invokeAdapterCompletion,
  wrapToolsWithTelemetry,
  type PipelineTelemetry,
} from './telemetry';

export interface SwarmSchedulerOptions {
  maxConcurrency: number;
  developerPolicy: RolePolicy;
  skillsDir: string;
  complexity?: ComplexityLevel;
  attempt?: number;
  initialCompletedSummaries?: Map<string, string>;
  developerSkillContext?: string;
  limits?: LimitsConfig;
  telemetry?: PipelineTelemetry;
  phaseLabel?: string;
  onPackageComplete?: (packageId: string, summary: string) => void | Promise<void>;
}

const DEFAULT_MAX_SUMMARY_CHARS = 1_200;

function truncateSummary(summary: string, maxChars: number): string {
  const trimmed = summary.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n... [summary truncated]`;
}

export async function runDependencyAwareSwarm(
  packages: WorkPackage[],
  specSummary: string,
  developerRoleMd: string,
  adapter: IdeHostAdapter,
  options: SwarmSchedulerOptions
): Promise<Map<string, string>> {
  const remaining = new Map(packages.map((p) => [p.id, p]));
  const completedSummaries = new Map<string, string>(options.initialCompletedSummaries ?? []);
  const running = new Set<Promise<void>>();
  const policy = options.developerPolicy;
  const maxSummaryChars = options.limits?.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS;
  const phasePrefix = options.phaseLabel ?? 'Swarm';
  let firstError: unknown = null;

  const sharedSystemPrompt = options.developerSkillContext
    ? `${developerRoleMd}\n\n${options.developerSkillContext}`
    : developerRoleMd;

  while ((remaining.size > 0 || running.size > 0) && !firstError) {
    assertNotAborted(adapter);
    const ready = Array.from(remaining.values()).filter((pkg) =>
      pkg.dependsOn.every((depId) => completedSummaries.has(depId))
    );

    if (ready.length === 0 && running.size === 0 && remaining.size > 0) {
      throw new Error('Swarm deadlock: remaining WorkPackages have unsatisfied dependencies.');
    }

    while (ready.length > 0 && running.size < options.maxConcurrency) {
      const pkg = ready.shift()!;
      remaining.delete(pkg.id);

      const task = (async () => {
        assertNotAborted(adapter);
        adapter.reportProgress(`🐝 [${pkg.specialty}] starting: ${pkg.title}...`);

        const upstream =
          pkg.dependsOn.length > 0
            ? '\n### Completed dependencies:\n' +
              pkg.dependsOn
                .map((id) => `- ${id}: ${truncateSummary(completedSummaries.get(id) ?? '', maxSummaryChars)}`)
                .join('\n')
            : '';

        const allTools = [
          ...createScopedTools(adapter.workspaceRoot, pkg.allowedFiles, options.skillsDir, {
            maxReadChars: options.limits?.maxReadChars,
            maxListFiles: options.limits?.maxListFiles,
          }),
          ...(adapter.getExternalTools?.() ?? []),
        ].filter((t) => isToolAllowed(t.name, policy.allowedTools));

        const trackedTools = wrapToolsWithTelemetry(adapter, 'developer', allTools, pkg.id);
        const effectiveTier = resolveEffectiveTier(
          'developer',
          {
            complexity: options.complexity,
            attempt: options.attempt,
            hasRetryFeedback: pkg.instructions.includes('FIX THESE VERIFICATION ERRORS'),
          },
          policy.tier
        );

        const messages: ChatMessage[] = [
          { role: 'system', content: sharedSystemPrompt },
          {
            role: 'user',
            content:
              `ARCHITECTURE: ${specSummary}${upstream}\n\n` +
              `TASK (${pkg.id}): ${pkg.instructions}\n` +
              `ALLOWED FILES: ${pkg.allowedFiles.join(', ')}\n\n` +
              `Finish with a concise handoff summary (changed files + exported signatures, max 150 words).`,
          },
        ];

        const summary = await invokeAdapterCompletion(
          adapter,
          `${phasePrefix}:${pkg.id}`,
          messages,
          trackedTools,
          effectiveTier,
          {
            maxToolIterations: options.limits?.maxToolIterations,
            telemetry: options.telemetry,
            maxTotalEstimatedTokens: options.limits?.maxTotalEstimatedTokens,
          }
        );

        const truncatedSummary = truncateSummary(summary, maxSummaryChars);
        completedSummaries.set(pkg.id, truncatedSummary);
        await options.onPackageComplete?.(pkg.id, truncatedSummary);
        adapter.streamText(`- ✅ **${pkg.title}** (\`${pkg.id}\`) completed\n`);
      })()
        .catch((err) => {
          if (!firstError) firstError = err;
        })
        .finally(() => {
          running.delete(task);
        });

      running.add(task);
    }

    if (running.size > 0) {
      await Promise.race(running);
    }
  }

  if (running.size > 0) {
    await Promise.allSettled(Array.from(running));
  }

  if (firstError) {
    throw firstError;
  }

  return completedSummaries;
}
