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
import { collectWorkspaceFiles, createScopedTools, resolveSafePath } from '../tools/scopedFileTools';
import { extractJsonString } from '../utils/jsonExtractor';
import { runDependencyAwareSwarm } from './swarmScheduler';
import { createVerificationGate } from './gates/gateFactory';
import { routeCompilerErrorsToPackages } from './gates/errorRouter';
import type { VerificationFailure } from './gates/verificationGate';
import { clearCheckpoint, loadCheckpoint, saveCheckpoint } from './checkpoint';
import {
  PipelineTelemetry,
  assertNotAborted,
  invokeAdapterCompletion,
  wrapToolsWithTelemetry,
} from './telemetry';

const execFileAsync = promisify(execFile);

const MAX_INVALID_OUTPUT_CHARS = 2_000;
const MAX_ARCHITECT_TREE_FILES = 80;
const MAX_ERRORS_PER_PACKAGE = 15;
const MAX_FALLBACK_FILE_CHARS = 4_000;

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

function formatDedupedFailures(failures: VerificationFailure[]): string {
  const seen = new Set<string>();
  const unique: VerificationFailure[] = [];
  for (const err of failures) {
    const key = `${err.filePath ?? ''}:${err.lineNumber ?? ''}:${err.problem}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(err);
  }

  const shown = unique.slice(0, MAX_ERRORS_PER_PACKAGE);
  const lines = shown.map(
    (e) => `- ${e.filePath ?? 'unknown'} (line ${e.lineNumber ?? '?'}): ${e.problem}`
  );
  if (unique.length > MAX_ERRORS_PER_PACKAGE) {
    lines.push(`- ... (+${unique.length - MAX_ERRORS_PER_PACKAGE} more errors omitted)`);
  }
  return lines.join('\n');
}

async function collectFileSnapshots(
  workspaceRoot: string,
  files: string[],
  maxChars: number,
  headingPrefix: string
): Promise<string> {
  const sections: string[] = [];
  let usedChars = 0;

  for (const relFile of files) {
    if (usedChars >= maxChars) break;
    try {
      const fullPath = resolveSafePath(workspaceRoot, relFile);
      const content = await fs.readFile(fullPath, 'utf-8');
      const remaining = Math.min(MAX_FALLBACK_FILE_CHARS, maxChars - usedChars);
      const snippet =
        content.length > remaining ? `${content.slice(0, remaining)}\n... [truncated]` : content;
      const section = `### ${headingPrefix}: ${relFile}\n\`\`\`\n${snippet}\n\`\`\``;
      sections.push(section);
      usedChars += section.length;
    } catch {
      // Ignore files that cannot be read.
    }
  }

  return sections.join('\n\n');
}

/**
 * Collects a compact git diff for modified files (falling back to bounded content for untracked files or non-git workspaces).
 */
async function collectReviewDiffContext(
  workspaceRoot: string,
  files: string[],
  maxChars: number
): Promise<string> {
  const uniqueFiles = Array.from(new Set(files));
  if (uniqueFiles.length === 0) return '';

  let diffText = '';
  let gitAvailable = true;
  try {
    const { stdout } = await execFileAsync('git', ['diff', 'HEAD', '--no-color', '--', ...uniqueFiles], {
      cwd: workspaceRoot,
      timeout: 15_000,
    });
    diffText = stdout.trim();
  } catch {
    try {
      const { stdout } = await execFileAsync('git', ['diff', '--no-color', '--', ...uniqueFiles], {
        cwd: workspaceRoot,
        timeout: 15_000,
      });
      diffText = stdout.trim();
    } catch {
      gitAvailable = false;
    }
  }

  if (!gitAvailable) {
    return collectFileSnapshots(workspaceRoot, uniqueFiles, maxChars, 'File');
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

  if (untrackedFiles.length > 0) {
    const remainingBudget = Math.max(0, maxChars - (sections[0]?.length ?? 0));
    const untrackedSnapshots = await collectFileSnapshots(
      workspaceRoot,
      untrackedFiles,
      remainingBudget,
      'New file'
    );
    if (untrackedSnapshots) sections.push(untrackedSnapshots);
  }

  const combined = sections.join('\n\n');
  if (!combined) {
    return collectFileSnapshots(workspaceRoot, uniqueFiles, maxChars, 'File');
  }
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

  let plan: SwarmPlan | null = null;
  const completedSummaries = new Map<string, string>();
  let resumedFromCheckpoint = false;

  if (adapter.resume) {
    const checkpoint = await loadCheckpoint(adapter.workspaceRoot);
    if (checkpoint && checkpoint.prompt === userPrompt) {
      plan = checkpoint.plan;
      for (const [id, summary] of Object.entries(checkpoint.completedSummaries)) {
        completedSummaries.set(id, summary);
      }
      resumedFromCheckpoint = true;
      adapter.streamText(
        `♻️ Resuming from checkpoint (${completedSummaries.size}/${plan.packages.length} package(s) already completed).\n\n`
      );
    }
  }

  if (!plan) {
    // Pre-inject a compact workspace tree so Architect can plan without spending an extra reasoning turn listing files.
    let tree = await collectWorkspaceFiles(adapter.workspaceRoot, {
      maxFiles: MAX_ARCHITECT_TREE_FILES,
      prefixes: config.allowedPathPrefixes,
    });
    if (tree.files.length === 0) {
      tree = await collectWorkspaceFiles(adapter.workspaceRoot, {
        maxFiles: MAX_ARCHITECT_TREE_FILES,
        maxDepth: 3,
      });
    }
    const workspaceTreeText =
      tree.files.length > 0
        ? `${tree.files.join('\n')}${tree.truncated ? `\n... (truncated at ${MAX_ARCHITECT_TREE_FILES} files)` : ''}`
        : '(no files found)';

    // 1. ARCHITECT + ZOD VALIDATION + FEEDBACK-DRIVEN REVIEW GATE
    // Place the minified schema once in the system message for prompt caching & zero duplication on revisions.
    const swarmPlanSchema = createSwarmPlanSchema(config);
    const { $schema: _omitSchema, ...compactJsonSchema } = z.toJSONSchema(
      swarmPlanSchema
    ) as Record<string, unknown>;
    const jsonSchema = JSON.stringify(compactJsonSchema);
    const archTools = wrapToolsWithTelemetry(
      adapter,
      'architect',
      [
        ...createScopedTools(adapter.workspaceRoot, [], config.skillsDir, toolLimits),
        ...(adapter.getExternalTools?.() ?? []),
      ].filter((t) => isToolAllowed(t.name, config.rolePolicies.architect.allowedTools))
    );

    const archSystemMessage: ChatMessage = {
      role: 'system',
      content:
        `${architectMd}\n\n` +
        `Project: ${config.projectName} (preset: ${config.preset})\n` +
        `Allowed path prefixes: ${config.allowedPathPrefixes.join(', ')}\n` +
        `Available specialties: ${config.specialties.join(', ')}\n\n` +
        `Available skills:\n${skillIndex}\n\n` +
        `OUTPUT JSON SCHEMA:\n${jsonSchema}`,
    };
    const initialArchTaskMessage: ChatMessage = {
      role: 'user',
      content:
        `WORKSPACE FILES:\n${workspaceTreeText}\n\n` +
        `Break down the task into WorkPackages. Respond EXCLUSIVELY with valid JSON matching the schema in the system prompt.\n\n` +
        `TASK: ${userPrompt}`,
    };

    let archMessages: ChatMessage[] = [archSystemMessage, initialArchTaskMessage];
    const maxJsonAttempts = Math.max(1, config.maxJsonAttempts);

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
          archMessages.push({
            role: 'user',
            content: `Fix these JSON errors and respond only with JSON:\n${errMsg}`,
          });
          nextTier = resolveEffectiveTier('architect', { hasRetryFeedback: true }, config.rolePolicies.architect.tier);
        } catch (e: any) {
          archMessages.push({ role: 'assistant', content: clippedRaw });
          archMessages.push({ role: 'user', content: `Invalid JSON (${e.message}). Return only raw JSON.` });
          // Use the fast tier to cheaply repair pure JSON syntax errors.
          nextTier = 'fast';
        }
      }

      if (!plan) {
        throw new Error(`Architect could not generate a valid SwarmPlan after ${maxJsonAttempts} attempt(s).`);
      }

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
      // Reset history on revision to keep only system (with cached schema), original task, latest plan, and feedback.
      archMessages = [
        archSystemMessage,
        initialArchTaskMessage,
        { role: 'assistant', content: JSON.stringify(plan) },
        {
          role: 'user',
          content: `Revise the SwarmPlan based on the human feedback below. Respond EXCLUSIVELY with valid JSON matching the schema in the system prompt.\n\nFEEDBACK:\n${feedback}`,
        },
      ];
    }

    await saveCheckpoint(adapter.workspaceRoot, {
      prompt: userPrompt,
      plan,
      completedSummaries: Object.fromEntries(completedSummaries),
    });
  }

  // 3. PARALLEL SWARM + VERIFICATION GATE LOOP
  const gate = createVerificationGate(config.verificationGate);
  const originalPackages = plan.packages;
  let activePackages = resumedFromCheckpoint
    ? originalPackages.filter((p) => !completedSummaries.has(p.id))
    : originalPackages;
  if (activePackages.length === 0 && resumedFromCheckpoint) {
    activePackages = [];
  }
  const maxAttempts = gate ? Math.max(1, config.maxRepairAttempts) : 1;

  let checkpointChain = Promise.resolve();
  const persistCheckpoint = () => {
    checkpointChain = checkpointChain.then(() =>
      saveCheckpoint(adapter.workspaceRoot, {
        prompt: userPrompt,
        plan: plan!,
        completedSummaries: Object.fromEntries(completedSummaries),
      })
    );
    return checkpointChain;
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    assertNotAborted(adapter);
    if (activePackages.length > 0) {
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
          onPackageComplete: async (id, summary) => {
            completedSummaries.set(id, summary);
            await persistCheckpoint();
          },
        }
      );

      for (const [id, summary] of stepSummaries) {
        completedSummaries.set(id, summary);
      }

      await persistCheckpoint();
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
      const errText = formatDedupedFailures(errs);
      return {
        ...pkg,
        instructions: `Goal: ${pkg.title}\n\nFIX THESE VERIFICATION ERRORS (prefer edit_project_file on the failing lines):\n${errText}`,
      };
    });
  }

  // 4. CODE REVIEWER (receives spec + architecture summary + skill index + compact diff/file fallback)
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
    diffContext || 'No diff or readable file content available; use read_project_file to inspect modified files.',
    'Review these changes against the specification.',
  ].join('\n\n');

  const reviewSystemPrompt =
    skills.length > 0 ? `${reviewerMd}\n\nAvailable skills:\n${skillIndex}` : reviewerMd;

  const reviewReport = await invokeAdapterCompletion(
    adapter,
    'Reviewer',
    [
      { role: 'system', content: reviewSystemPrompt },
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
  await clearCheckpoint(adapter.workspaceRoot);
}
