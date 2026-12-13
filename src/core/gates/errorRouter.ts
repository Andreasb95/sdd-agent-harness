import type { WorkPackage } from '../../config/schemas/swarmPlan';
import type { VerificationFailure } from './verificationGate';

function normalizeFilePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function routeCompilerErrorsToPackages(packages: WorkPackage[], failures: VerificationFailure[]) {
  const brokenPackages = new Map<string, VerificationFailure[]>();
  const unownedFailures: VerificationFailure[] = [];

  for (const failure of failures) {
    if (!failure.filePath) {
      unownedFailures.push(failure);
      continue;
    }

    const normalizedFailurePath = normalizeFilePath(failure.filePath);
    const owner = packages.find((pkg) =>
      pkg.allowedFiles.some((allowed) => normalizeFilePath(allowed) === normalizedFailurePath)
    );

    if (owner) {
      brokenPackages.set(owner.id, [...(brokenPackages.get(owner.id) ?? []), failure]);
    } else {
      unownedFailures.push(failure);
    }
  }

  const rerunIds = new Set<string>(brokenPackages.keys());
  let added = true;
  while (added) {
    added = false;
    for (const pkg of packages) {
      if (!rerunIds.has(pkg.id) && pkg.dependsOn.some((dep) => rerunIds.has(dep))) {
        rerunIds.add(pkg.id);
        added = true;
      }
    }
  }

  return {
    brokenPackages,
    unownedFailures,
    packagesToRerun: packages.filter((p) => rerunIds.has(p.id)),
  };
}
