import { ComplexityLevel, WorkPackage } from '../config/schemas/swarmPlan';
import { IdeHostAdapter, ChatMessage } from './hostAdapter';
import { RolePolicy, isToolAllowed, resolveEffectiveTier } from '../config/agentPolicies';
import { createScopedTools } from '../tools/scopedFileTools';
import { assertNotAborted, wrapToolsWithTelemetry } from './telemetry';

export interface SwarmSchedulerOptions {
  maxConcurrency: number;
  developerPolicy: RolePolicy;
  skillsDir: string;
  complexity?: ComplexityLevel;
  attempt?: number;
}

export async function runDependencyAwareSwarm(
  packages: WorkPackage[],
  specSummary: string,
  developerRoleMd: string,
  adapter: IdeHostAdapter,
  options: SwarmSchedulerOptions
): Promise<Map<string, string>> {
  const remaining = new Map(packages.map((p) => [p.id, p]));
  const completedSummaries = new Map<string, string>();
  const running = new Set<Promise<void>>();
  const policy = options.developerPolicy;
  let firstError: unknown = null;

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
              pkg.dependsOn.map((id) => `- ${id}: ${completedSummaries.get(id)}`).join('\n')
            : '';

        const allTools = [
          ...createScopedTools(adapter.workspaceRoot, pkg.allowedFiles, options.skillsDir),
          ...(adapter.getExternalTools?.() ?? []),
        ].filter((t) => isToolAllowed(t.name, policy.allowedTools));

        const trackedTools = wrapToolsWithTelemetry(adapter, 'developer', allTools, pkg.id);
        const effectiveTier = resolveEffectiveTier(
          'developer',
          {
            complexity: options.complexity,
            attempt: options.attempt,
            hasRetryFeedback: pkg.instructions.includes('FIX THESE VERIFICATION ERRORS:'),
          },
          policy.tier
        );

        const messages: ChatMessage[] = [
          { role: 'system', content: developerRoleMd },
          {
            role: 'user',
            content: `ARCHITECTURE: ${specSummary}${upstream}\n\nTASK (${pkg.id}): ${pkg.instructions}\nALLOWED FILES: ${pkg.allowedFiles.join(', ')}`,
          },
        ];

        const summary = await adapter.generateCompletion(messages, trackedTools, effectiveTier);
        completedSummaries.set(pkg.id, summary);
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
