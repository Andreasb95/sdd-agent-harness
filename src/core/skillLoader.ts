import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface SkillMeta {
  name: string;
  description: string;
  dirPath: string;
}

export async function discoverSkills(
  workspaceRoot: string,
  skillsDir = '.agent/skills'
): Promise<SkillMeta[]> {
  const fullSkillsDir = path.resolve(workspaceRoot, skillsDir);
  const results: SkillMeta[] = [];

  try {
    const entries = await fs.readdir(fullSkillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(fullSkillsDir, entry.name, 'SKILL.md');
      try {
        const content = await fs.readFile(skillFile, 'utf-8');
        const descMatch = content.match(/description:\s*(.+)/);
        results.push({
          name: entry.name,
          description: descMatch ? descMatch[1].trim() : 'Skill documentation',
          dirPath: path.join(fullSkillsDir, entry.name),
        });
      } catch {}
    }
  } catch {}

  return results;
}

export async function loadSkillContent(
  workspaceRoot: string,
  skillName: string,
  skillsDir = '.agent/skills'
): Promise<string> {
  if (!/^[a-z0-9-]+$/.test(skillName)) {
    throw new Error(`Invalid skill name: ${skillName}`);
  }
  const skillPath = path.resolve(workspaceRoot, skillsDir, skillName, 'SKILL.md');
  return fs.readFile(skillPath, 'utf-8');
}
