import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';

export const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const SkillFrontmatterSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(SKILL_NAME_RE, 'Skill name must be lowercase alphanumeric with single hyphens only'),
  description: z.string().min(1).max(1024),
  license: z.string().min(1).optional(),
  compatibility: z.string().max(500).optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  'allowed-tools': z.string().optional(),
});

export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>;

export interface SkillResources {
  references: string[];
  scripts: string[];
  assets: string[];
}

export interface SkillMeta {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowedTools?: string;
  dirPath: string;
  resources: SkillResources;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parses and validates YAML frontmatter from a SKILL.md document according to the Agent Skills Open Standard.
 */
export function parseSkillFrontmatter(
  markdown: string,
  expectedDirName?: string
): { frontmatter: SkillFrontmatter; body: string } {
  const normalized = markdown.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    throw new Error('Invalid SKILL.md: missing YAML frontmatter delimited by ---.');
  }

  const rawFrontmatter = match[1];
  const body = match[2];
  const parsed: Record<string, unknown> = {};
  let inMetadataBlock = false;
  const metadataMap: Record<string, string> = {};

  for (const rawLine of rawFrontmatter.split('\n')) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;

    if (inMetadataBlock) {
      const indentedMatch = rawLine.match(/^[ \t]+([A-Za-z0-9_.-]+):\s*(.*)$/);
      if (indentedMatch) {
        metadataMap[indentedMatch[1]] = stripQuotes(indentedMatch[2]);
        continue;
      }
      inMetadataBlock = false;
    }

    const fieldMatch = rawLine.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!fieldMatch) {
      throw new Error(`Invalid frontmatter line in SKILL.md: "${rawLine}"`);
    }

    const [, key, rawValue] = fieldMatch;
    if (key === 'metadata' && rawValue.trim() === '') {
      inMetadataBlock = true;
      parsed.metadata = metadataMap;
      continue;
    }

    parsed[key] = stripQuotes(rawValue);
  }

  const frontmatter = SkillFrontmatterSchema.parse(parsed);
  if (expectedDirName && frontmatter.name !== expectedDirName) {
    throw new Error(
      `Skill frontmatter name "${frontmatter.name}" must match directory name "${expectedDirName}"`
    );
  }

  return { frontmatter, body };
}

async function listSubdirFiles(skillDir: string, subdir: string): Promise<string[]> {
  const targetDir = path.join(skillDir, subdir);
  const collected: string[] = [];

  async function walk(currentDir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        collected.push(path.relative(skillDir, fullPath).replace(/\\/g, '/'));
      }
    }
  }

  await walk(targetDir);
  return collected.sort();
}

export async function discoverSkillResources(skillDir: string): Promise<SkillResources> {
  const [references, scripts, assets] = await Promise.all([
    listSubdirFiles(skillDir, 'references'),
    listSubdirFiles(skillDir, 'scripts'),
    listSubdirFiles(skillDir, 'assets'),
  ]);
  return { references, scripts, assets };
}

export async function discoverSkills(
  workspaceRoot: string,
  skillsDir = '.agent/skills'
): Promise<SkillMeta[]> {
  const fullSkillsDir = path.resolve(workspaceRoot, skillsDir);
  const results: SkillMeta[] = [];

  let entries;
  try {
    entries = await fs.readdir(fullSkillsDir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(fullSkillsDir, entry.name);
    const skillFile = path.join(skillDir, 'SKILL.md');

    let content: string;
    try {
      content = await fs.readFile(skillFile, 'utf-8');
    } catch {
      continue;
    }

    const { frontmatter } = parseSkillFrontmatter(content, entry.name);
    const resources = await discoverSkillResources(skillDir);

    results.push({
      name: frontmatter.name,
      description: frontmatter.description,
      license: frontmatter.license,
      compatibility: frontmatter.compatibility,
      metadata: frontmatter.metadata,
      allowedTools: frontmatter['allowed-tools'],
      dirPath: skillDir,
      resources,
    });
  }

  return results.sort((a, b) => a.name.localeCompare(b.name));
}

export async function loadSkillContent(
  workspaceRoot: string,
  skillName: string,
  skillsDir = '.agent/skills'
): Promise<string> {
  if (!SKILL_NAME_RE.test(skillName)) {
    throw new Error(`Invalid skill name: ${skillName}`);
  }

  const skillDir = path.resolve(workspaceRoot, skillsDir, skillName);
  const skillPath = path.join(skillDir, 'SKILL.md');
  const content = await fs.readFile(skillPath, 'utf-8');
  parseSkillFrontmatter(content, skillName);

  const resources = await discoverSkillResources(skillDir);
  const sections: string[] = [];
  if (resources.references.length > 0) {
    sections.push(`- **references**: ${resources.references.join(', ')}`);
  }
  if (resources.scripts.length > 0) {
    sections.push(`- **scripts**: ${resources.scripts.join(', ')}`);
  }
  if (resources.assets.length > 0) {
    sections.push(`- **assets**: ${resources.assets.join(', ')}`);
  }

  if (sections.length === 0) {
    return content;
  }

  return `${content.trimEnd()}\n\n## Bundled Resources\nLoad on demand via \`load_skill\` with \`resourcePath\`:\n${sections.join('\n')}\n`;
}

export async function loadSkillResource(
  workspaceRoot: string,
  skillName: string,
  resourcePath: string,
  skillsDir = '.agent/skills'
): Promise<string> {
  if (!SKILL_NAME_RE.test(skillName)) {
    throw new Error(`Invalid skill name: ${skillName}`);
  }
  if (path.isAbsolute(resourcePath) || resourcePath.startsWith('/')) {
    throw new Error(`Path traversal denied: absolute resourcePath "${resourcePath}" is not allowed.`);
  }

  const skillDir = path.resolve(workspaceRoot, skillsDir, skillName);
  const resolved = path.resolve(skillDir, resourcePath);
  const relative = path.relative(skillDir, resolved);

  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Path traversal denied: "${resourcePath}" escapes skill directory.`);
  }

  return fs.readFile(resolved, 'utf-8');
}
