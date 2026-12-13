import * as path from 'node:path';
import { z } from 'zod';
import type { SddConfig } from '../sddConfig';

export interface WorkPackage {
  id: string;
  specialty: string;
  title: string;
  instructions: string;
  allowedFiles: string[];
  dependsOn: string[];
}

export type ComplexityLevel = 'low' | 'medium' | 'high';

export interface SwarmPlan {
  architectureSummary: string;
  complexity?: ComplexityLevel;
  packages: WorkPackage[];
}

function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Builds a SwarmPlan Zod schema parameterized by the active project's specialties, allowed path prefixes, and maxPackages.
 */
export function createSwarmPlanSchema(
  config: Pick<SddConfig, 'specialties' | 'allowedPathPrefixes' | 'maxPackages'>
) {
  const normalizedPrefixes = config.allowedPathPrefixes.map((prefix) => normalizePosixPath(prefix));
  const specialtyTuple = config.specialties as [string, ...string[]];

  const workPackageSchema = z.object({
    id: z.string().regex(/^wp-[a-z0-9-]+$/, 'Must start with wp-, e.g. wp-core-service'),
    specialty: z.enum(specialtyTuple),
    title: z.string().min(5),
    instructions: z.string().min(15),
    allowedFiles: z
      .array(
        z
          .string()
          .refine((p) => !path.isAbsolute(p) && !p.startsWith('/'), 'Absolute paths are not allowed')
          .refine((p) => !normalizePosixPath(p).split('/').includes('..'), 'Path traversal is not allowed')
          .refine(
            (p) => normalizedPrefixes.some((prefix) => normalizePosixPath(p).startsWith(prefix)),
            `File path must start with one of: ${normalizedPrefixes.join(', ')}`
          )
      )
      .min(1),
    dependsOn: z.array(z.string()).default([]),
  });

  return z
    .object({
      architectureSummary: z.string(),
      complexity: z.enum(['low', 'medium', 'high']).default('medium'),
      packages: z.array(workPackageSchema).min(1).max(config.maxPackages),
    })
    .superRefine((plan, ctx) => {
      const idSet = new Set(plan.packages.map((p) => p.id));
      const seenFiles = new Map<string, string>();

      for (const pkg of plan.packages) {
        for (const file of pkg.allowedFiles) {
          const normalizedFile = normalizePosixPath(file);
          const owner = seenFiles.get(normalizedFile);
          if (owner) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `File conflict: "${normalizedFile}" is owned by both "${owner}" and "${pkg.id}".`,
              path: ['packages'],
            });
          }
          seenFiles.set(normalizedFile, pkg.id);
        }

        for (const depId of pkg.dependsOn) {
          if (depId === pkg.id) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Package "${pkg.id}" cannot depend on itself.`,
              path: ['packages'],
            });
          } else if (!idSet.has(depId)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Package "${pkg.id}" depends on unknown ID "${depId}".`,
              path: ['packages'],
            });
          }
        }
      }

      const inDegree = new Map<string, number>();
      const adj = new Map<string, string[]>();
      for (const pkg of plan.packages) {
        inDegree.set(pkg.id, pkg.dependsOn.length);
        for (const dep of pkg.dependsOn) {
          adj.set(dep, [...(adj.get(dep) ?? []), pkg.id]);
        }
      }

      const queue = plan.packages.filter((p) => p.dependsOn.length === 0).map((p) => p.id);
      let visited = 0;
      while (queue.length > 0) {
        const current = queue.shift()!;
        visited++;
        for (const neighbor of adj.get(current) ?? []) {
          const next = (inDegree.get(neighbor) ?? 1) - 1;
          inDegree.set(neighbor, next);
          if (next === 0) queue.push(neighbor);
        }
      }

      if (visited !== plan.packages.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Circular dependency detected in dependsOn.',
          path: ['packages'],
        });
      }
    });
}
