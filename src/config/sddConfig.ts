import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { PRESETS } from './presets';

export const ModelConfigSchema = z.object({
  fast: z.string().min(1).default('gpt-4o-mini'),
  standard: z.string().min(1).default('claude-sonnet-4.6'),
  reasoning: z.string().min(1).default('claude-opus-4.6'),
});

export const RolePolicyConfigSchema = z.object({
  requiredSkills: z.array(z.string()),
  allowedOptionalSkills: z.array(z.string()),
  allowedTools: z.array(z.string()),
  tier: z.enum(['fast', 'standard', 'reasoning']),
});

export const VerificationGateConfigSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('typescript'),
    tsconfigPath: z.string().min(1).default('tsconfig.json'),
    testCommand: z.string().min(1).optional(),
    timeoutMs: z.number().int().positive().default(120_000),
  }),
  z.object({
    type: z.literal('command'),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    timeoutMs: z.number().int().positive().default(120_000),
  }),
  z.object({
    type: z.literal('none'),
  }),
]);

export const LimitsConfigSchema = z.object({
  maxToolIterations: z.number().int().min(1).max(100).default(20),
  maxReadChars: z.number().int().min(1000).max(200_000).default(24_000),
  maxListFiles: z.number().int().min(10).max(5_000).default(250),
  maxSummaryChars: z.number().int().min(200).max(10_000).default(1_200),
  maxTotalEstimatedTokens: z.number().int().positive().optional(),
});

export const SddConfigSchema = z.object({
  preset: z.enum(['typescript-node', 'custom']).default('typescript-node'),
  projectName: z.string().min(1).default('my-project'),
  allowedPathPrefixes: z.array(z.string().min(1)).min(1),
  specialties: z.array(z.string().min(1)).min(1),
  maxPackages: z.number().int().min(1).max(20).default(6),
  maxConcurrency: z.number().int().min(1).max(10).default(3),
  maxJsonAttempts: z.number().int().min(1).max(10).default(3),
  maxRepairAttempts: z.number().int().min(0).max(5).default(3),
  rolesDir: z.string().min(1).default('.agent/roles'),
  skillsDir: z.string().min(1).default('.agent/skills'),
  models: ModelConfigSchema,
  limits: LimitsConfigSchema,
  verificationGate: VerificationGateConfigSchema,
  rolePolicies: z.object({
    architect: RolePolicyConfigSchema,
    developer: RolePolicyConfigSchema,
    reviewer: RolePolicyConfigSchema,
  }),
});

export type ModelConfig = z.infer<typeof ModelConfigSchema>;
export type LimitsConfig = z.infer<typeof LimitsConfigSchema>;
export type RolePolicyConfig = z.infer<typeof RolePolicyConfigSchema>;
export type VerificationGateConfig = z.infer<typeof VerificationGateConfigSchema>;
export type SddConfig = z.infer<typeof SddConfigSchema>;
export type SddPresetName = SddConfig['preset'];

/**
 * Loads and validates sdd.config.json from the workspace, merging overrides on top of the selected preset.
 */
export async function loadSddConfig(workspaceRoot: string, configPath?: string): Promise<SddConfig> {
  const resolvedPath = path.resolve(workspaceRoot, configPath ?? 'sdd.config.json');
  let rawUserConfig: Record<string, unknown> = {};

  try {
    const raw = await fs.readFile(resolvedPath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid SDD config in "${resolvedPath}": expected a JSON object.`);
    }
    rawUserConfig = parsed as Record<string, unknown>;
  } catch (err: any) {
    if (err?.code === 'ENOENT' && !configPath) {
      return structuredClone(PRESETS['typescript-node']);
    }
    throw err;
  }

  const presetName: SddPresetName =
    rawUserConfig.preset === 'custom' ? 'custom' : 'typescript-node';
  const base = PRESETS[presetName];

  const userModels =
    rawUserConfig.models && typeof rawUserConfig.models === 'object' && !Array.isArray(rawUserConfig.models)
      ? (rawUserConfig.models as Record<string, unknown>)
      : {};

  const userLimits =
    rawUserConfig.limits && typeof rawUserConfig.limits === 'object' && !Array.isArray(rawUserConfig.limits)
      ? (rawUserConfig.limits as Record<string, unknown>)
      : {};

  const userPolicies =
    rawUserConfig.rolePolicies &&
    typeof rawUserConfig.rolePolicies === 'object' &&
    !Array.isArray(rawUserConfig.rolePolicies)
      ? (rawUserConfig.rolePolicies as Record<string, unknown>)
      : {};

  const mergeRolePolicy = (role: 'architect' | 'developer' | 'reviewer') => {
    const override = userPolicies[role];
    if (override && typeof override === 'object' && !Array.isArray(override)) {
      return { ...base.rolePolicies[role], ...(override as Record<string, unknown>) };
    }
    return { ...base.rolePolicies[role] };
  };

  const merged = {
    ...base,
    ...rawUserConfig,
    preset: presetName,
    models: { ...base.models, ...userModels },
    limits: { ...base.limits, ...userLimits },
    verificationGate: rawUserConfig.verificationGate ?? base.verificationGate,
    rolePolicies: {
      architect: mergeRolePolicy('architect'),
      developer: mergeRolePolicy('developer'),
      reviewer: mergeRolePolicy('reviewer'),
    },
  };

  return SddConfigSchema.parse(merged);
}
