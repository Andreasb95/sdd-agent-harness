import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { ToolDefinition } from '../core/hostAdapter';
import { loadSkillContent, loadSkillResource } from '../core/skillLoader';

const WriteInputSchema = z.object({
  filePath: z.string(),
  content: z.string(),
});

const ReadInputSchema = z.object({
  filePath: z.string(),
});

const ListFilesSchema = z.object({
  dir: z.string().optional(),
  maxDepth: z.number().int().min(1).max(6).optional(),
});

const LoadSkillSchema = z.object({
  skillName: z.string(),
  resourcePath: z.string().optional(),
});

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist']);

function normalizePosix(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Resolves a workspace-relative path and rejects absolute paths or directory traversal outside workspaceRoot.
 */
export function resolveSafePath(workspaceRoot: string, relPath: string): string {
  if (path.isAbsolute(relPath) || relPath.startsWith('/')) {
    throw new Error(`Path traversal denied: absolute path "${relPath}" is not allowed.`);
  }

  const root = path.resolve(workspaceRoot);
  const resolved = path.resolve(root, relPath);
  const relative = path.relative(root, resolved);

  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Path traversal denied: "${relPath}" escapes workspace root.`);
  }

  return resolved;
}

async function collectFiles(
  workspaceRoot: string,
  currentDir: string,
  depth: number,
  maxDepth: number,
  out: string[]
): Promise<void> {
  if (depth > maxDepth) return;
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(workspaceRoot, fullPath, depth + 1, maxDepth, out);
    } else if (entry.isFile()) {
      out.push(path.relative(workspaceRoot, fullPath).replace(/\\/g, '/'));
    }
  }
}

export function createScopedTools(
  workspaceRoot: string,
  allowedWriteFiles: string[],
  skillsDir = '.agent/skills'
): ToolDefinition[] {
  const normalizedAllowed = new Set(allowedWriteFiles.map((f) => normalizePosix(f)));

  return [
    {
      name: 'load_skill',
      description: `Load SKILL.md from ${skillsDir}/<skillName>/ (omit resourcePath) or load a bundled reference/script/asset on demand (pass resourcePath, e.g. "references/typescript-checklist.md").`,
      inputSchema: z.toJSONSchema(LoadSkillSchema) as Record<string, unknown>,
      execute: async (rawArgs) => {
        const { skillName, resourcePath } = LoadSkillSchema.parse(rawArgs);
        if (resourcePath) {
          return await loadSkillResource(workspaceRoot, skillName, resourcePath, skillsDir);
        }
        return await loadSkillContent(workspaceRoot, skillName, skillsDir);
      },
    },
    {
      name: 'list_project_files',
      description: 'List files in the project workspace (skipping node_modules, .git, and dist).',
      inputSchema: z.toJSONSchema(ListFilesSchema) as Record<string, unknown>,
      execute: async (rawArgs) => {
        const { dir = '.', maxDepth = 3 } = ListFilesSchema.parse(rawArgs ?? {});
        const targetDir = dir === '.' ? path.resolve(workspaceRoot) : resolveSafePath(workspaceRoot, dir);
        const files: string[] = [];
        await collectFiles(path.resolve(workspaceRoot), targetDir, 1, maxDepth, files);
        return files.sort();
      },
    },
    {
      name: 'read_project_file',
      description: 'Read an existing file in the project workspace.',
      inputSchema: z.toJSONSchema(ReadInputSchema) as Record<string, unknown>,
      execute: async (rawArgs) => {
        const { filePath } = ReadInputSchema.parse(rawArgs);
        const fullPath = resolveSafePath(workspaceRoot, filePath);
        return await fs.readFile(fullPath, 'utf-8');
      },
    },
    {
      name: 'write_project_file',
      description: 'Write or update a file within your assigned allowedFiles.',
      inputSchema: z.toJSONSchema(WriteInputSchema) as Record<string, unknown>,
      execute: async (rawArgs) => {
        const { filePath, content } = WriteInputSchema.parse(rawArgs);
        const cleanRel = normalizePosix(filePath);

        if (!normalizedAllowed.has(cleanRel)) {
          throw new Error(
            `ACCESS DENIED: You are not allowed to write to "${cleanRel}". Your allowed files are: ${Array.from(normalizedAllowed).join(', ')}`
          );
        }

        const fullPath = resolveSafePath(workspaceRoot, cleanRel);
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, content, 'utf-8');
        return { status: 'written', filePath: cleanRel };
      },
    },
  ];
}
