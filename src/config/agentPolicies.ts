import { PRESETS } from './presets';
import type { RolePolicyConfig } from './sddConfig';

export type SddRole = 'architect' | 'developer' | 'reviewer';
export type RolePolicy = RolePolicyConfig;

export const ROLE_POLICIES: Record<SddRole, RolePolicy> = PRESETS['typescript-node'].rolePolicies;

export function isToolAllowed(toolName: string, patterns: string[]): boolean {
  return patterns.some((p) => (p.endsWith('*') ? toolName.startsWith(p.slice(0, -1)) : toolName === p));
}
