import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { SwarmPlan } from '../config/schemas/swarmPlan';

export const CHECKPOINT_FILENAME = '.sdd-state.json';

export interface PipelineCheckpoint {
  prompt: string;
  plan: SwarmPlan;
  completedSummaries: Record<string, string>;
  updatedAt: string;
}

export async function saveCheckpoint(
  workspaceRoot: string,
  data: Omit<PipelineCheckpoint, 'updatedAt'>
): Promise<void> {
  const checkpointPath = path.join(path.resolve(workspaceRoot), CHECKPOINT_FILENAME);
  const payload: PipelineCheckpoint = {
    ...data,
    updatedAt: new Date().toISOString(),
  };
  await fs.writeFile(checkpointPath, JSON.stringify(payload, null, 2), 'utf-8');
}

export async function loadCheckpoint(workspaceRoot: string): Promise<PipelineCheckpoint | null> {
  const checkpointPath = path.join(path.resolve(workspaceRoot), CHECKPOINT_FILENAME);
  try {
    const raw = await fs.readFile(checkpointPath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<PipelineCheckpoint>;
    if (!parsed || typeof parsed.prompt !== 'string' || !parsed.plan || !Array.isArray(parsed.plan.packages)) {
      return null;
    }
    return {
      prompt: parsed.prompt,
      plan: parsed.plan,
      completedSummaries:
        parsed.completedSummaries && typeof parsed.completedSummaries === 'object'
          ? parsed.completedSummaries
          : {},
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    return null;
  }
}

export async function clearCheckpoint(workspaceRoot: string): Promise<void> {
  const checkpointPath = path.join(path.resolve(workspaceRoot), CHECKPOINT_FILENAME);
  try {
    await fs.rm(checkpointPath, { force: true });
  } catch {
    // Ignore cleanup errors.
  }
}
