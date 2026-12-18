import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { IdeHostAdapter, ChatMessage, ReviewGateResult } from './hostAdapter';
import { loadSddConfig } from '../config/sddConfig';
import { SwarmPlan, createSwarmPlanSchema } from '../config/schemas/swarmPlan';
import { isToolAllowed, resolveEffectiveTier } from '../config/agentPolicies';
import { discoverSkills, loadSkillContent } from './skillLoader';
import { createScopedTools, resolveSafePath } from '../tools/scopedFileTools';
import { extractJsonString } from '../utils/jsonExtractor';
import { runDependencyAwareSwarm } from './swarmScheduler';
import { createVerificationGate } from './gates/gateFactory';
import { routeCompilerErrorsToPackages } from './gates/errorRouter';
import {
  PipelineTelemetry,
  assertNotAborted,
  invokeAdapterCompletion,
  wrapToolsWithTelemetry,
} from './telemetry';

const execFileAsync = promisify(execFile);

const MAX_INVALID_OUTPUT_CHARS = 2_000;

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

/**
 * Collects a compact git diff for modified files (falling back to bounded content for untracked/new files).
 * Degrades gracefully when the workspace is not a git repository.
 */
async function collectReviewDiffContext(
  workspaceRoot: string,
  files: string[],
  maxChars: number
): Promise<string> {
  const uniqueFiles = Array.from(new Set(files));
  if (uniqueFiles.length === 0) return '';

  let diffText = '';
  try {
    const { stdout } = await execFileAsync('git', ['diff', '--no-color', '--', ...uniqueFiles], {
      cwd: workspaceRoot,
      timeout: 15_000,
    });
    diffText = stdout.trim();
  } catch {
    return '';
  }

  let untrackedFiles: string[] = [];
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '--others', '--exclude-standard', '--', ...uniqueFiles],
      { cwd: workspaceRoot, timeout: 15_000 }
    );
    untrackedFiles = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    untrackedFiles = [];
  }

  const sections: string[] = [];
  if (diffText) {
    sections.push(`### Git diff\n\`\`\`diff\n${diffText}\n\`\`\``);
  }

  for (const relFile of untrackedFiles) {
    try {
      const fullPath = resolveSafePath(workspaceRoot, relFile);
      const content = await fs.readFile(fullPath, 'utf-8');
      const snippet =
        content.length > 4_000 ? `${content.slice(0, 4_000)}\n... [truncated]` : content;
      sections.push(`### New file: ${relFile}\n\`\`\`\n${snippet}\n\`\`\``);
    } catch {
      // Ignore files that cannot be read.
    }
  }

  const combined = sections.join('\n\n');
  if (combined.length <= maxChars) return combined;
  return `${combined.slice(0, maxChars)}\n\n... [review diff truncated at ${maxChars} chars; use read_project_file for details]`;
}

export async function runFullSDDPipeline(userPrompt: string, adapter: IdeHostAdapter): Promise<void> {
  const config = adapter.config ?? (await loadSddConfig(adapter.workspaceRoot, adapter.configPath));
  const telemetry = new PipelineTelemetry();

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

  // Pre-load required developer skills once so every parallel worker shares the same cached system prompt.
  const requiredSkillSections: string[] = [];
  for (const skillName of config.rolePolicies.developer.requiredSkills) {
    try {
      const content = await loadSkillContent(adapter.workspaceRoot, skillName, config.skillsDir);
      requiredSkillSections.push(`## Required Skill: ${skillName}\n${content.trim()}`);
    } catch {
      // Missing skill files should not abort the pipeline; developer can still proceed.
    }
  }

  const optionalDevSkills = skills.filter(
    (s) =>
      config.rolePolicies.developer.allowedOptionalSkills.includes(s.name) &&
      !config.rolePolicies.developer.requiredSkills.includes(s.name)
  );
  const optionalSkillIndex =
    optionalDevSkills.length > 0
      ? `## Optional Skills (load on demand via load_skill)\n${optionalDevSkills.map((s) => `- ${s.name}: ${s.description}`).join('\n')}`
      : '';
  const developerSkillContext = [...requiredSkillSections, optionalSkillIndex]
    .filter(Boolean)
    .join('\n\n');

  const toolLimits = {
    maxReadChars: config.limits.maxReadChars,
    maxListFiles: config.limits.maxListFiles,
  };

  // 1. ARCHITECT + ZOD VALIDATION + FEEDBACK-DRIVEN REVIEW GATE (compact schema saves prompt tokens)
  const swarmPlanSchema = createSwarmPlanSchema(config);
  const jsonSchema = JSON.stringify(z.toJSONSchema(swarmPlanSchema));
  const archTools = wrapToolsWithTelemetry(
    adapter,
    'architect',
    [
      ...createScopedTools(adapter.workspaceRoot, [], config.skillsDir, toolLimits),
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
    let nextTier = resolveEffectiveTier('architect', undefined, config.rolePolicies.architect.tier);
    for (let attempt = 1; attempt <= maxJsonAttempts; attempt++) {
      assertNotAborted(adapter);
      adapter.reportProgress(`🏗️ Architect generating SwarmPlan (attempt ${attempt}/${maxJsonAttempts})...`);
      const raw = await invokeAdapterCompletion(
        adapter,
        `Architect#${attempt}`,
        archMessages,
        archTools,
        nextTier,
        {
          maxToolIterations: config.limits.maxToolIterations,
          telemetry,
          maxTotalEstimatedTokens: config.limits.maxTotalEstimatedTokens,
        }
      );

      const clippedRaw =
        raw.length > MAX_INVALID_OUTPUT_CHARS
          ? `${raw.slice(0, MAX_INVALID_OUTPUT_CHARS)}\n... [truncated]`
          : raw;

      try {
        const parsed = JSON.parse(extractJsonString(raw));
        const res = swarmPlanSchema.safeParse(parsed);
        if (res.success) {
          plan = res.data;
          break;
        }
        archMessages.push({ role: 'assistant', content: clippedRaw });
        const errMsg = res.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n');
        archMessages.push({ role: 'user', content: `Fix these JSON errors and respond only with JSON:\n${errMsg}` });
        nextTier = resolveEffectiveTier('architect', { hasRetryFeedback: true }, config.rolePolicies.architect.tier);
      } catch (e: any) {
        archMessages.push({ role: 'assistant', content: clippedRaw });
        archMessages.push({ role: 'user', content: `Invalid JSON (${e.message}). Return only raw JSON.` });
        // Use the fast tier to cheaply repair pure JSON syntax errors.
        nextTier = 'fast';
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
  const originalPackages = plan.packages;
  let activePackages = originalPackages;
  const completedSummaries = new Map<string, string>();
  const maxAttempts = gate ? Math.max(1, config.maxRepairAttempts) : 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    assertNotAborted(adapter);
    const stepSummaries = await runDependencyAwareSwarm(
      activePackages,
      plan.architectureSummary,
      developerMd,
      adapter,
      {
        maxConcurrency: config.maxConcurrency,
        developerPolicy: config.rolePolicies.developer,
        skillsDir: config.skillsDir,
        complexity: plan.complexity,
        attempt,
        initialCompletedSummaries: completedSummaries,
        developerSkillContext,
        limits: config.limits,
        telemetry,
        phaseLabel: attempt === 1 ? 'Swarm' : `Repair#${attempt - 1}`,
      }
    );

    for (const [id, summary] of stepSummaries) {
      completedSummaries.set(id, summary);
    }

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

    const repairPlan = routeCompilerErrorsToPackages(originalPackages, result.failures, {
      includeDependents: false,
      fallbackTestPackages: true,
    });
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
      return {
        ...pkg,
        instructions: `${pkg.instructions}\n\nFIX THESE VERIFICATION ERRORS (prefer edit_project_file):\n${errText}`,
      };
    });
  }

  // 4. CODE REVIEWER (receives spec + architecture summary + compact git diff to minimize tool roundtrips)
  assertNotAborted(adapter);
  adapter.reportProgress('🔍 Code Reviewer reviewing the result...');
  const allModifiedFiles = originalPackages.flatMap((p) => p.allowedFiles);
  const reviewTools = wrapToolsWithTelemetry(
    adapter,
    'reviewer',
    createScopedTools(adapter.workspaceRoot, [], config.skillsDir, toolLimits).filter((t) =>
      isToolAllowed(t.name, config.rolePolicies.reviewer.allowedTools)
    )
  );
  const diffContext = await collectReviewDiffContext(
    adapter.workspaceRoot,
    allModifiedFiles,
    config.limits.maxReadChars
  );

  const reviewUserContent = [
    `TASK SPECIFICATION:\n${userPrompt}`,
    `ARCHITECTURE SUMMARY:\n${plan.architectureSummary}`,
    `MODIFIED FILES:\n${allModifiedFiles.join(', ')}`,
    diffContext || 'No git diff available; use read_project_file to inspect modified files.',
    'Review these changes against the specification.',
  ].join('\n\n');

  const reviewReport = await invokeAdapterCompletion(
    adapter,
    'Reviewer',
    [
      { role: 'system', content: reviewerMd },
      { role: 'user', content: reviewUserContent },
    ],
    reviewTools,
    resolveEffectiveTier('reviewer', { complexity: plan.complexity }, config.rolePolicies.reviewer.tier),
    {
      maxToolIterations: config.limits.maxToolIterations,
      telemetry,
      maxTotalEstimatedTokens: config.limits.maxTotalEstimatedTokens,
    }
  );

  adapter.streamText(`\n### 🔍 Code Review\n${reviewReport}\n`);
  adapter.streamText(telemetry.formatSummaryMarkdown());
}
