import type { SddConfig, SddPresetName } from './sddConfig';

export const PRESETS: Record<SddPresetName, SddConfig> = {
  'typescript-node': {
    preset: 'typescript-node',
    projectName: 'my-typescript-project',
    allowedPathPrefixes: ['src/', 'tests/'],
    specialties: ['backend', 'frontend', 'core', 'tests'],
    maxPackages: 6,
    maxConcurrency: 3,
    maxJsonAttempts: 3,
    maxRepairAttempts: 3,
    rolesDir: '.agent/roles',
    skillsDir: '.agent/skills',
    models: {
      fast: 'gpt-4o-mini',
      standard: 'claude-sonnet-4.6',
      reasoning: 'claude-opus-4.6',
    },
    verificationGate: {
      type: 'typescript',
      tsconfigPath: 'tsconfig.json',
      timeoutMs: 120_000,
    },
    rolePolicies: {
      architect: {
        requiredSkills: [],
        allowedOptionalSkills: ['typescript-clean-code', 'node-testing-best-practices'],
        allowedTools: ['load_skill', 'list_project_files', 'read_project_file', 'mcp_*'],
        tier: 'reasoning',
      },
      developer: {
        requiredSkills: ['typescript-clean-code'],
        allowedOptionalSkills: ['node-testing-best-practices'],
        allowedTools: ['load_skill', 'list_project_files', 'read_project_file', 'write_project_file'],
        tier: 'standard',
      },
      reviewer: {
        requiredSkills: [],
        allowedOptionalSkills: ['typescript-clean-code', 'node-testing-best-practices'],
        allowedTools: ['load_skill', 'list_project_files', 'read_project_file'],
        tier: 'reasoning',
      },
    },
  },
  custom: {
    preset: 'custom',
    projectName: 'my-custom-project',
    allowedPathPrefixes: ['src/'],
    specialties: ['core', 'tests'],
    maxPackages: 6,
    maxConcurrency: 3,
    maxJsonAttempts: 3,
    maxRepairAttempts: 3,
    rolesDir: '.agent/roles',
    skillsDir: '.agent/skills',
    models: {
      fast: 'gpt-4o-mini',
      standard: 'claude-sonnet-4.6',
      reasoning: 'claude-opus-4.6',
    },
    verificationGate: {
      type: 'none',
    },
    rolePolicies: {
      architect: {
        requiredSkills: [],
        allowedOptionalSkills: [],
        allowedTools: ['load_skill', 'list_project_files', 'read_project_file', 'mcp_*'],
        tier: 'reasoning',
      },
      developer: {
        requiredSkills: [],
        allowedOptionalSkills: [],
        allowedTools: ['load_skill', 'list_project_files', 'read_project_file', 'write_project_file'],
        tier: 'standard',
      },
      reviewer: {
        requiredSkills: [],
        allowedOptionalSkills: [],
        allowedTools: ['load_skill', 'list_project_files', 'read_project_file'],
        tier: 'reasoning',
      },
    },
  },
};
