import { PRESETS } from './presets';
import type { RolePolicyConfig } from './sddConfig';

export type SddRole = 'architect' | 'developer' | 'reviewer';
export type RolePolicy = RolePolicyConfig;

export const ROLE_POLICIES: Record<SddRole, RolePolicy> = PRESETS['typescript-node'].rolePolicies;

export function isToolAllowed(toolName: string, patterns: string[]): boolean {
  return patterns.some((p) => (p.endsWith('*') ? toolName.startsWith(p.slice(0, -1)) : toolName === p));
}

export type ModelTier = 'fast' | 'standard' | 'reasoning';

export interface TierResolutionOptions {
  complexity?: 'low' | 'medium' | 'high';
  hasRetryFeedback?: boolean;
  attempt?: number;
}

export function resolveEffectiveTier(
  role: SddRole,
  options?: TierResolutionOptions,
  baseTierOverride?: ModelTier
): ModelTier {
  const complexity = options?.complexity ?? 'medium';
  const isRetry = Boolean(options?.hasRetryFeedback) || (options?.attempt !== undefined && options.attempt > 1);

  if (role === 'architect') {
    return baseTierOverride ?? 'reasoning';
  }

  if (role === 'developer') {
    if (baseTierOverride && baseTierOverride !== 'standard') {
      if (isRetry && baseTierOverride === 'fast') return 'standard';
      return baseTierOverride;
    }
    if (isRetry) {
      return complexity === 'low' ? 'standard' : 'reasoning';
    }
    if (complexity === 'low') return 'fast';
    if (complexity === 'high') return 'reasoning';
    return 'standard';
  }

  if (role === 'reviewer') {
    if (baseTierOverride && baseTierOverride !== 'reasoning') {
      return baseTierOverride;
    }
    if (complexity === 'high' || isRetry) return 'reasoning';
    return 'standard';
  }

  return baseTierOverride ?? 'standard';
}
