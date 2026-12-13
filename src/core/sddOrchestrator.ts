import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { IdeHostAdapter, ChatMessage, ReviewGateResult } from './hostAdapter';
import { loadSddConfig } from '../config/sddConfig';
import { SwarmPlan, createSwarmPlanSchema } from '../config/schemas/swarmPlan';
import { isToolAllowed, resolveEffectiveTier } from '../config/agentPolicies';
import { discoverSkills } from './skillLoader';
import { createScopedTools } from '../tools/scopedFileTools';
import { extractJsonString } from '../utils/jsonExtractor';
import { runDependencyAwareSwarm } from './swarmScheduler';
import { createVerificationGate } from './gates/gateFactory';
import { routeCompilerErrorsToPackages } from './gates/errorRouter';
import { assertNotAborted, wrapToolsWithTelemetry } from './telemetry';

async function askReviewGate(
  adapter: IdeHostAdapter,
  title: string,
  description: string
): Promise<ReviewGateResult> {
  if (adapter.requestReviewGate) {
    return adapter.requestReviewGate(title, description);
  }
  const approved = await adapter.requestApproval(title, description);
  return { action: approved ? 'approve' : 'cancel' };
}

async function readRoleMd(workspaceRoot: string, rolesDir: string, role: string): Promise<string> {
  return fs.readFile(path.resolve(workspaceRoot, rolesDir, `${role}.md`), 'utf-8');
}

export async function runFullSDDPipeline(userPrompt: string, adapter: IdeHostAdapter): Promise<void> {
  const config = await loadSddConfig(adapter.workspaceRoot, adapter.configPath);

  const [architectMd, developerMd, reviewerMd] = await Promise.all([
    readRoleMd(adapter.workspaceRoot, config.rolesDir, 'architect'),
    readRoleMd(adapter.workspaceRoot, config.rolesDir, 'developer'),
    readRoleMd(adapter.workspaceRoot, config.rolesDir, 'reviewer'),
  ]);

  const skills = await discoverSkills(adapter.workspaceRoot, config.skillsDir);
  const skillIndex =
    skills.length > 0
      ? skills.map((s) => `- ${s.name}: ${s.description}`).join('\n')
      : '- (none)';

  // 1. ARCHITECT + ZOD VALIDATION + FEEDBACK-DRIVEN REVIEW GATE
  const swarmPlanSchema = createSwarmPlanSchema(config);
  const jsonSchema = JSON.stringify(z.toJSONSchema(swarmPlanSchema), null, 2);
  const archTools = wrapToolsWithTelemetry(
    adapter,
    'architect',
    [
      ...createScopedTools(adapter.workspaceRoot, [], config.skillsDir),
      ...(adapter.getExternalTools?.() ?? []),
    ].filter((t) => isToolAllowed(t.name, config.rolePolicies.architect.allowedTools))
  );

  const archMessages: ChatMessage[] = [
    {
      role: 'system',
      content: `${architectMd}\n\nProject: ${config.projectName} (preset: ${config.preset})\nAllowed path prefixes: ${config.allowedPathPrefixes.join(', ')}\nAvailable specialties: ${config.specialties.join(', ')}\n\nAvailable skills:\n${skillIndex}`,
    },
    {
      role: 'user',
      content: `Break down the task into WorkPackages. Respond EXCLUSIVELY with valid JSON matching this schema:\n${jsonSchema}\n\nTASK: ${userPrompt}`,
    },
  ];

  const maxJsonAttempts = Math.max(1, config.maxJsonAttempts);
  let plan: SwarmPlan | null = null;

  while (true) {
    plan = null;
    for (let attempt = 1; attempt <= maxJsonAttempts; attempt++) {
      assertNotAborted(adapter);
      adapter.reportProgress(`🏗️ Architect generating SwarmPlan (attempt ${attempt}/${maxJsonAttempts})...`);
      const raw = await adapter.generateCompletion(
        archMessages,
        archTools,
        resolveEffectiveTier('architect', undefined, config.rolePolicies.architect.tier)
      );
      archMessages.push({ role: 'assistant', content: raw });

      try {
        const parsed = JSON.parse(extractJsonString(raw));
        const res = swarmPlanSchema.safeParse(parsed);
        if (res.success) {
          plan = res.data;
          break;
        }
        const errMsg = res.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
        archMessages.push({ role: 'user', content: `Fix these JSON errors and respond only with JSON:\n${errMsg}` });
      } catch (e: any) {
        archMessages.push({ role: 'user', content: `Invalid JSON (${e.message}). Return only raw JSON.` });
      }
    }

    if (!plan) throw new Error(`Architect could not generate a valid SwarmPlan after ${maxJsonAttempts} attempt(s).`);

    // 2. HITL APPROVAL / FEEDBACK GATE
    const planPreview = plan.packages
      .map((p) => `- **${p.title}** (\`${p.id}\`) -> ${p.allowedFiles.join(', ')}`)
      .join('\n');

    adapter.streamText(
      `### 📐 SwarmPlan (Complexity: ${(plan.complexity ?? 'medium').toUpperCase()})\n${plan.architectureSummary}\n\n${planPreview}\n\n`
    );
    const decision = await askReviewGate(
      adapter,
      'Approve SwarmPlan',
      'Approve this plan to start parallel development, or provide feedback to revise it:'
    );

    if (decision.action === 'approve') {
      break;
    }
    if (decision.action === 'cancel') {
      adapter.streamText('🛑 Aborted by user.\n');
      return;
    }

    const feedback = decision.feedback?.trim() ?? '';
    adapter.streamText(`\n**Human Feedback for Architect:** ${feedback}\n`);
    archMessages.push({
      role: 'user',
      content: `Revise the SwarmPlan based on the human feedback below. Respond EXCLUSIVELY with valid JSON matching this schema:\n${jsonSchema}\n\nFEEDBACK:\n${feedback}`,
    });
  }

  // 3. PARALLEL SWARM + VERIFICATION GATE LOOP
  const gate = createVerificationGate(config.verificationGate);
  let activePackages = plan.packages;
  const maxAttempts = gate ? Math.max(1, config.maxRepairAttempts) : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    assertNotAborted(adapter);
    await runDependencyAwareSwarm(activePackages, plan.architectureSummary, developerMd, adapter, {
      maxConcurrency: config.maxConcurrency,
      developerPolicy: config.rolePolicies.developer,
      skillsDir: config.skillsDir,
      complexity: plan.complexity,
      attempt,
    });

    if (!gate) {
      adapter.streamText('\nℹ️ Verification gate is set to "none" — skipping automated verification.\n');
      break;
    }

    adapter.reportProgress(`🛡️ Running ${gate.name} (attempt ${attempt}/${maxAttempts})...`);
    const result = await gate.run(adapter.workspaceRoot);

    if (result.success) {
      adapter.streamText(`\n✅ **${gate.name} passed!**\n`);
      break;
    }

    const repairPlan = routeCompilerErrorsToPackages(plan.packages, result.failures);
    if (repairPlan.brokenPackages.size === 0) {
      const details =
        result.rawErrorSummary ??
        repairPlan.unownedFailures.map((f) => f.problem).join('\n') ??
        'Unknown verification error';
      throw new Error(`${gate.name} failed without package file ownership:\n${details}`);
    }

    if (attempt === maxAttempts) {
      adapter.streamText(
        `\n❌ **${gate.name} still failing after ${maxAttempts} attempt(s).**\n${result.rawErrorSummary ?? ''}\n`
      );
      break;
    }

    adapter.streamText(
      `\n⚠️ Verification errors in ${repairPlan.brokenPackages.size} package(s) — re-running affected packages...\n`
    );
    activePackages = repairPlan.packagesToRerun.map((pkg) => {
      const errs = repairPlan.brokenPackages.get(pkg.id);
      if (!errs) return pkg;
      const errText = errs
        .map((e) => `- ${e.filePath ?? 'unknown'} (line ${e.lineNumber ?? '?'}): ${e.problem}`)
        .join('\n');
      return { ...pkg, instructions: `${pkg.instructions}\n\nFIX THESE VERIFICATION ERRORS:\n${errText}` };
    });
  }

  // 4. CODE REVIEWER
  assertNotAborted(adapter);
  adapter.reportProgress('🔍 Code Reviewer reviewing the result...');
  const allModifiedFiles = plan.packages.flatMap((p) => p.allowedFiles);
  const reviewTools = wrapToolsWithTelemetry(
    adapter,
    'reviewer',
    createScopedTools(adapter.workspaceRoot, [], config.skillsDir).filter((t) =>
      isToolAllowed(t.name, config.rolePolicies.reviewer.allowedTools)
    )
  );
  const reviewReport = await adapter.generateCompletion(
    [
      { role: 'system', content: reviewerMd },
      { role: 'user', content: `Review these files against the specification: ${allModifiedFiles.join(', ')}` },
    ],
    reviewTools,
    resolveEffectiveTier('reviewer', { complexity: plan.complexity }, config.rolePolicies.reviewer.tier)
  );

  adapter.streamText(`\n### 🔍 Code Review\n${reviewReport}\n`);
}
