import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { ToolDefinition } from '../core/hostAdapter';
import { loadSkillContent, loadSkillResource } from '../core/skillLoader';

const WriteInputSchema = z.object({
  filePath: z.string(),
  content: z.string(),
});

const EditOperationSchema = z.object({
  target: z.string().min(1),
  replacement: z.string(),
  replaceAll: z.boolean().optional(),
});

const EditInputSchema = z.object({
  filePath: z.string(),
  target: z.string().min(1).optional(),
  replacement: z.string().optional(),
  replaceAll: z.boolean().optional(),
  edits: z.array(EditOperationSchema).min(1).optional(),
});

const ReadInputSchema = z.object({
  filePath: z.string(),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
});

const ListFilesSchema = z.object({
  dir: z.string().optional(),
  maxDepth: z.number().int().min(1).max(6).optional(),
});

const SearchFilesSchema = z.object({
  query: z.string().min(1),
  dir: z.string().optional(),
  isRegex: z.boolean().optional(),
  ignoreCase: z.boolean().optional(),
  maxMatches: z.number().int().min(1).max(100).optional(),
});

const LoadSkillSchema = z.object({
  skillName: z.string(),
  resourcePath: z.string().optional(),
});

export interface ScopedToolsLimits {
  maxReadChars?: number;
  maxListFiles?: number;
}

export interface SearchMatch {
  filePath: string;
  lineNumber: number;
  line: string;
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
]);

const DEFAULT_MAX_READ_CHARS = 24_000;
const DEFAULT_MAX_LIST_FILES = 250;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_LINE_CHARS = 200;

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
  out: string[],
  limit?: number,
  prefixes?: string[]
): Promise<boolean> {
  if (depth > maxDepth) return false;
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      const truncated = await collectFiles(
        workspaceRoot,
        fullPath,
        depth + 1,
        maxDepth,
        out,
        limit,
        prefixes
      );
      if (truncated) return true;
    } else if (entry.isFile()) {
      const rel = path.relative(workspaceRoot, fullPath).replace(/\\/g, '/');
      if (prefixes && prefixes.length > 0 && !prefixes.some((p) => rel.startsWith(p))) {
        continue;
      }
      if (limit !== undefined && out.length >= limit) {
        return true;
      }
      out.push(rel);
    }
  }
  return false;
}

/**
 * Lists files in the workspace (skipping ignored build/cache dirs) with optional depth, cap, and prefix filtering.
 */
export async function collectWorkspaceFiles(
  workspaceRoot: string,
  options?: { dir?: string; maxDepth?: number; maxFiles?: number; prefixes?: string[] }
): Promise<{ files: string[]; truncated: boolean }> {
  const root = path.resolve(workspaceRoot);
  const targetDir = !options?.dir || options.dir === '.' ? root : resolveSafePath(root, options.dir);
  const normalizedPrefixes = options?.prefixes?.map((p) => normalizePosix(p));
  const files: string[] = [];
  const truncated = await collectFiles(
    root,
    targetDir,
    1,
    options?.maxDepth ?? 4,
    files,
    options?.maxFiles,
    normalizedPrefixes
  );
  files.sort();
  return { files, truncated };
}

export function createScopedTools(
  workspaceRoot: string,
  allowedWriteFiles: string[],
  skillsDir = '.agent/skills',
  limits?: ScopedToolsLimits
): ToolDefinition[] {
  const normalizedAllowed = new Set(allowedWriteFiles.map((f) => normalizePosix(f)));
  const maxReadChars = limits?.maxReadChars ?? DEFAULT_MAX_READ_CHARS;
  const maxListFiles = limits?.maxListFiles ?? DEFAULT_MAX_LIST_FILES;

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
      description: `List files in the project workspace (capped at ${maxListFiles} files; skips build/cache/node_modules/.git directories).`,
      inputSchema: z.toJSONSchema(ListFilesSchema) as Record<string, unknown>,
      execute: async (rawArgs) => {
        const { dir = '.', maxDepth = 3 } = ListFilesSchema.parse(rawArgs ?? {});
        const { files, truncated } = await collectWorkspaceFiles(workspaceRoot, {
          dir,
          maxDepth,
          maxFiles: maxListFiles,
        });
        if (truncated) {
          files.push(`... (truncated at ${maxListFiles} files; pass 'dir' to narrow)`);
        }
        return files;
      },
    },
    {
      name: 'search_project_files',
      description: 'Search text or regex across project files to locate symbols without reading entire files.',
      inputSchema: z.toJSONSchema(SearchFilesSchema) as Record<string, unknown>,
      execute: async (rawArgs) => {
        const {
          query,
          dir = '.',
          isRegex = false,
          ignoreCase = false,
          maxMatches = 30,
        } = SearchFilesSchema.parse(rawArgs);
        const root = path.resolve(workspaceRoot);
        const { files } = await collectWorkspaceFiles(root, { dir, maxDepth: 6 });

        let regex: RegExp | null = null;
        if (isRegex) {
          try {
            regex = new RegExp(query, ignoreCase ? 'i' : '');
          } catch (err: unknown) {
            throw new Error(`Invalid regex "${query}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const needle = ignoreCase ? query.toLowerCase() : query;
        const matches: SearchMatch[] = [];

        for (const relFile of files) {
          if (matches.length >= maxMatches) break;
          const fullPath = path.join(root, relFile);
          let stat;
          try {
            stat = await fs.stat(fullPath);
          } catch {
            continue;
          }
          if (stat.size > MAX_SEARCH_FILE_BYTES) continue;

          let content: string;
          try {
            content = await fs.readFile(fullPath, 'utf-8');
          } catch {
            continue;
          }

          if (content.includes('\0')) continue;

          const lines = content.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const found = regex
              ? regex.test(line)
              : ignoreCase
                ? line.toLowerCase().includes(needle)
                : line.includes(needle);
            if (found) {
              const trimmed = line.trim();
              matches.push({
                filePath: relFile,
                lineNumber: i + 1,
                line:
                  trimmed.length > MAX_SEARCH_LINE_CHARS
                    ? `${trimmed.slice(0, MAX_SEARCH_LINE_CHARS)}...`
                    : trimmed,
              });
              if (matches.length >= maxMatches) break;
            }
          }
        }

        return matches;
      },
    },
    {
      name: 'read_project_file',
      description: `Read a file (or optional 1-based startLine/endLine range) in the project workspace. Output is truncated at ${maxReadChars} characters.`,
      inputSchema: z.toJSONSchema(ReadInputSchema) as Record<string, unknown>,
      execute: async (rawArgs) => {
        const { filePath, startLine, endLine } = ReadInputSchema.parse(rawArgs);
        const fullPath = resolveSafePath(workspaceRoot, filePath);
        const raw = await fs.readFile(fullPath, 'utf-8');

        let content = raw;
        if (startLine !== undefined || endLine !== undefined) {
          const lines = raw.split(/\r?\n/);
          const from = Math.max(1, startLine ?? 1);
          const to = Math.min(lines.length, endLine ?? lines.length);
          if (from > to) {
            return '';
          }
          content = lines.slice(from - 1, to).join('\n');
        }

        if (content.length > maxReadChars) {
          const totalLines = raw.split(/\r?\n/).length;
          return `${content.slice(0, maxReadChars)}\n\n... [truncated at ${maxReadChars} chars; file has ${totalLines} lines; pass startLine/endLine to read a specific section]`;
        }

        return content;
      },
    },
    {
      name: 'edit_project_file',
      description:
        'Apply one targeted search/replace edit ({ filePath, target, replacement }) or an atomic batch ({ filePath, edits: [{ target, replacement, replaceAll? }] }) within allowedFiles. Preferred over write_project_file to save output tokens.',
      inputSchema: z.toJSONSchema(EditInputSchema) as Record<string, unknown>,
      execute: async (rawArgs) => {
        const { filePath, target, replacement, replaceAll = false, edits } = EditInputSchema.parse(rawArgs);
        const cleanRel = normalizePosix(filePath);

        if (!normalizedAllowed.has(cleanRel)) {
          throw new Error(
            `ACCESS DENIED: You are not allowed to edit "${cleanRel}". Your allowed files are: ${Array.from(normalizedAllowed).join(', ')}`
          );
        }

        const operations =
          edits && edits.length > 0
            ? edits
            : target !== undefined && replacement !== undefined
              ? [{ target, replacement, replaceAll }]
              : null;

        if (!operations) {
          throw new Error('Provide either "edits" or both "target" and "replacement".');
        }

        const fullPath = resolveSafePath(workspaceRoot, cleanRel);
        let updated = await fs.readFile(fullPath, 'utf-8');
        let totalReplacements = 0;

        // Apply all operations in memory first so a failing edit never leaves a partial write on disk.
        for (let idx = 0; idx < operations.length; idx++) {
          const op = operations[idx];
          const firstIdx = updated.indexOf(op.target);
          if (firstIdx === -1) {
            throw new Error(
              `Target text not found in "${cleanRel}" (edit ${idx + 1}/${operations.length}). Read the relevant lines first and retry with an exact match.`
            );
          }

          const occurrences = updated.split(op.target).length - 1;
          if (!op.replaceAll && occurrences > 1) {
            throw new Error(
              `Target text matched ${occurrences} times in "${cleanRel}" (edit ${idx + 1}/${operations.length}). Include more surrounding context or set replaceAll=true.`
            );
          }

          updated = op.replaceAll
            ? updated.split(op.target).join(op.replacement)
            : updated.slice(0, firstIdx) + op.replacement + updated.slice(firstIdx + op.target.length);
          totalReplacements += op.replaceAll ? occurrences : 1;
        }

        await fs.writeFile(fullPath, updated, 'utf-8');
        return {
          status: 'edited',
          filePath: cleanRel,
          replacements: totalReplacements,
        };
      },
    },
    {
      name: 'write_project_file',
      description: 'Create or fully overwrite a file within your assigned allowedFiles. Prefer edit_project_file for targeted changes to existing files.',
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
