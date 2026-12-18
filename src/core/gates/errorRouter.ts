import type { WorkPackage } from '../../config/schemas/swarmPlan';
import type { VerificationFailure } from './verificationGate';

export interface ErrorRoutingOptions {
  includeDependents?: boolean;
  fallbackTestPackages?: boolean;
}

function normalizeFilePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

export function routeCompilerErrorsToPackages(
  packages: WorkPackage[],
  failures: VerificationFailure[],
  options?: ErrorRoutingOptions
) {
  const includeDependents = options?.includeDependents ?? true;
  const fallbackTestPackages = options?.fallbackTestPackages ?? false;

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

  // When a test runner fails without a matched file path, optionally route test failures to test packages.
  if (fallbackTestPackages && brokenPackages.size === 0) {
    const testFailures = unownedFailures.filter((f) => f.source === 'test');
    if (testFailures.length > 0) {
      const testPackages = packages.filter(
        (pkg) =>
          pkg.specialty === 'tests' ||
          pkg.allowedFiles.some((f) => normalizeFilePath(f).startsWith('tests/'))
      );

      if (testPackages.length > 0) {
        for (const pkg of testPackages) {
          brokenPackages.set(pkg.id, [...(brokenPackages.get(pkg.id) ?? []), ...testFailures]);
        }
        for (let i = unownedFailures.length - 1; i >= 0; i--) {
          if (unownedFailures[i].source === 'test') {
            unownedFailures.splice(i, 1);
          }
        }
      }
    }
  }

  const rerunIds = new Set<string>(brokenPackages.keys());
  if (includeDependents) {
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
  }

  return {
    brokenPackages,
    unownedFailures,
    packagesToRerun: packages.filter((p) => rerunIds.has(p.id)),
  };
}
