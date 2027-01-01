/**
 * @fileoverview Contract compatibility, version comparison, and artifact freshness checks.
 *
 * Ensures upstream inputs and produced outputs match expected contract names,
 * semantic version minimums, persisted content hashes, and dependency fingerprints
 * before a stage is permitted to consume or commit artifacts.
 */
import { StageInputArtifact } from './registry';

/**
 * Snapshot of an artifact's persisted metadata and current hash/fingerprint state
 * used to verify whether it can be safely consumed downstream.
 */
export interface ProducedArtifactInfo {
  name: string;
  contract: string;
  version: string;
  status: string;
  contentHash: string;
  persistedHash: string;
  dependencyFingerprint: string;
  currentDependencyFingerprint: string;
  artifactVersion: number;
  expectedArtifactVersion: number;
}

/**
 * Compares two dot-separated version strings numerically (`1` if `v1 > v2`, `-1` if `v1 < v2`, `0` if equal).
 */
export function compareVersions(v1: string, v2: string): number {
  const parts1 = v1.split('.').map((p) => parseInt(p, 10) || 0);
  const parts2 = v2.split('.').map((p) => parseInt(p, 10) || 0);
  const maxLength = Math.max(parts1.length, parts2.length);

  for (let i = 0; i < maxLength; i++) {
    const val1 = parts1[i] || 0;
    const val2 = parts2[i] || 0;
    if (val1 > val2) return 1;
    if (val1 < val2) return -1;
  }
  return 0;
}

/**
 * Checks whether a produced artifact satisfies any matching entry in `required` by
 * verifying contract name equality and minimum semantic version.
 */
export function checkArtifactCompatibility(params: {
  produced: { name: string; contract: string; version: string };
  required: StageInputArtifact[];
}): { compatible: boolean; error?: string } {
  for (const req of params.required) {
    if (req.name === params.produced.name || req.contract === params.produced.contract) {
      if (req.contract !== params.produced.contract) {
        return {
          compatible: false,
          error: `Contract mismatch for artifact ${params.produced.name}. Expected ${req.contract}, got ${params.produced.contract}`,
        };
      }
      if (compareVersions(params.produced.version, req.minVersion) < 0) {
        return {
          compatible: false,
          error: `Version mismatch for artifact ${params.produced.name}. Produced ${params.produced.contract} v${params.produced.version}, required >= v${req.minVersion}`,
        };
      }
    }
  }
  return { compatible: true };
}

/**
 * Asserts artifact compatibility and throws a formatted blocking error if incompatible.
 */
export function assertArtifactCompatibility(params: {
  produced: { name: string; contract: string; version: string };
  required: StageInputArtifact[];
  stageName?: string;
}): void {
  const res = checkArtifactCompatibility(params);
  if (!res.compatible) {
    throw new Error(
      `CONTRACT COMPATIBILITY ERROR\n\nArtifact:\n  ${params.produced.name}\n\nProduced:\n  ${params.produced.contract} v${params.produced.version}\n\nError:\n  ${res.error}\n\nStage:\n  ${params.stageName || 'Unknown'}\n\nExecution blocked.`
    );
  }
}

/**
 * Aggregated result of evaluating all stage input policies against resolved artifacts.
 */
export interface InputPolicyCheckResult {
  compatible: boolean;
  errors: string[];
  warnings: string[];
  fallbacksUsed: string[];
}

/**
 * Evaluates a stage's `requiredInputs` against `resolvedInputs`, enforcing `BLOCK`,
 * `USE_FALLBACK`, and `WARN` missing-input policies as well as contract/version checks.
 */
export function checkInputPolicyCompatibility(params: {
  stageName: string;
  requiredInputs: StageInputArtifact[];
  resolvedInputs: Record<string, { contractName: string; contractVersion: string; status?: string; dependencyFingerprint?: string }>;
}): InputPolicyCheckResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fallbacksUsed: string[] = [];

  for (const req of params.requiredInputs) {
    const resolved = params.resolvedInputs[req.name];
    // Default to BLOCK when an input omits missingBehaviour so required inputs fail closed.
    const missingBehaviour = req.missingBehaviour || 'BLOCK';

    if (!resolved) {
      if (missingBehaviour === 'BLOCK') {
        errors.push(
          `CONTRACT INPUT ERROR: Required input artifact ${req.name} (${req.contract}) is missing for stage ${params.stageName}`
        );
      } else if (missingBehaviour === 'USE_FALLBACK') {
        fallbacksUsed.push(req.name);
        warnings.push(
          `[AGENT_ASSUMPTION | OVERRIDABLE] Conditional input ${req.name} (${req.contract}) missing for ${params.stageName}; using fallback workspace/architecture context.`
        );
      } else {
        warnings.push(
          `[AGENT_ASSUMPTION | OVERRIDABLE] Optional input ${req.name} (${req.contract}) omitted for ${params.stageName}; proceeding with explicit assumption if needed.`
        );
      }
      continue;
    }

    if (resolved.contractName !== req.contract) {
      errors.push(
        `CONTRACT INPUT ERROR: Contract mismatch for ${req.name} in stage ${params.stageName}. Expected ${req.contract}, got ${resolved.contractName}`
      );
    }
    if (compareVersions(resolved.contractVersion, req.minVersion) < 0) {
      errors.push(
        `CONTRACT INPUT ERROR: Version mismatch for ${req.name} in stage ${params.stageName}. Required >= ${req.minVersion}, got ${resolved.contractVersion}`
      );
    }
  }

  return {
    compatible: errors.length === 0,
    errors,
    warnings,
    fallbacksUsed,
  };
}

/**
 * Asserts that all resolved inputs satisfy the stage's input policy, throwing the first error otherwise.
 */
export function assertInputCompatibility(params: {
  stageName: string;
  requiredInputs: StageInputArtifact[];
  resolvedInputs: Record<string, { contractName: string; contractVersion: string; status?: string; dependencyFingerprint?: string }>;
}): void {
  const result = checkInputPolicyCompatibility(params);
  if (!result.compatible) {
    throw new Error(result.errors[0]);
  }
}

/**
 * Asserts that a stage's produced output matches the expected contract name and minimum version.
 */
export function assertOutputCompatibility(params: {
  stageName: string;
  expectedOutput: { name: string; contract: string; version: string };
  producedOutput: { name: string; contract: string; version: string };
}): void {
  if (params.producedOutput.contract !== params.expectedOutput.contract) {
    throw new Error(
      `CONTRACT OUTPUT ERROR: Stage ${params.stageName} produced contract ${params.producedOutput.contract}, expected ${params.expectedOutput.contract}`
    );
  }
  if (compareVersions(params.producedOutput.version, params.expectedOutput.version) < 0) {
    throw new Error(
      `CONTRACT OUTPUT ERROR: Stage ${params.stageName} produced output version ${params.producedOutput.version}, expected >= ${params.expectedOutput.version}`
    );
  }
}

/**
 * Verifies that an artifact is `ACCEPTED`, uncorrupted (hash match), fresh (dependency
 * fingerprint match), and at the expected monotonic artifact version.
 */
export function verifyArtifactConsumable(artifact: ProducedArtifactInfo): { consumable: boolean; reason?: string } {
  if (artifact.status !== 'ACCEPTED') {
    return { consumable: false, reason: `Artifact status is ${artifact.status}, expected ACCEPTED` };
  }
  if (artifact.contentHash !== artifact.persistedHash) {
    return { consumable: false, reason: `Artifact content hash mismatch. Found ${artifact.contentHash}, expected ${artifact.persistedHash}` };
  }
  if (artifact.dependencyFingerprint !== artifact.currentDependencyFingerprint) {
    return { consumable: false, reason: `Artifact dependency fingerprint is stale.` };
  }
  if (artifact.artifactVersion !== artifact.expectedArtifactVersion) {
    return { consumable: false, reason: `Artifact version mismatch (${artifact.artifactVersion} vs expected ${artifact.expectedArtifactVersion})` };
  }
  return { consumable: true };
}

/**
 * Asserts that a persisted stage artifact is `ACCEPTED` and matches `expectedDependencyFingerprint`,
 * preventing downstream stages from consuming stale upstream revisions.
 */
export function assertArtifactFreshForStage(params: {
  artifact: {
    filePath: string;
    status: string;
    dependencyFingerprint: string;
  };
  expectedDependencyFingerprint: string;
  stageName: string;
}): void {
  if (params.artifact.status !== 'ACCEPTED') {
    throw new Error(
      `CONTRACT STALE ERROR: Artifact ${params.artifact.filePath} for stage ${params.stageName} has status "${params.artifact.status}" (expected ACCEPTED).`
    );
  }
  if (params.artifact.dependencyFingerprint !== params.expectedDependencyFingerprint) {
    throw new Error(
      `CONTRACT STALE ERROR: Artifact ${params.artifact.filePath} for stage ${params.stageName} has stale dependency fingerprint "${params.artifact.dependencyFingerprint}" (expected "${params.expectedDependencyFingerprint}").`
    );
  }
}


