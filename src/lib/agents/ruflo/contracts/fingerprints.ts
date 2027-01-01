/**
 * @fileoverview Deterministic SHA-256 fingerprinting utilities for stage contracts,
 * upstream artifact dependency chains, and raw artifact contents.
 */
import crypto from 'crypto';
import { CONTRACT_VERSIONS, StageName } from './versions';

/**
 * Structured representation of the hashed components that form a contract fingerprint.
 */
export type ContractFingerprint = {
  contractName: string;
  contractVersion: string;
  schemaHash: string;
  promptHash: string;
  validatorHash: string;
};

/**
 * Computes a composite SHA-256 fingerprint over contract identity, version, schema,
 * prompt, and validator inputs.
 */
export function computeContractFingerprint(params: {
  contractName: string;
  contractVersion: string;
  schemaContent?: string;
  promptContent?: string;
  validatorContent?: string;
}): string {
  const schemaHash = crypto
    .createHash('sha256')
    .update(params.schemaContent || '')
    .digest('hex');
  const promptHash = crypto
    .createHash('sha256')
    .update(params.promptContent || '')
    .digest('hex');
  const validatorHash = crypto
    .createHash('sha256')
    .update(params.validatorContent || '')
    .digest('hex');

  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        contractName: params.contractName,
        contractVersion: params.contractVersion,
        schemaHash,
        promptHash,
        validatorHash,
      })
    )
    .digest('hex');
}

/**
 * Decoupled Stage Contract Fingerprint (Phase 3 RAID+):
 * Hashes ONLY artifactSchemaVersion, workflowVersion, schema shape, and validatorVersion.
 * Prompt/policy wording changes (promptVersion / policyVersion / systemPrompt) are tracked in
 * telemetry and NEVER invalidate accepted downstream artifacts.
 */
export function computeStageContractFingerprint(stageName: StageName): string {
  const versionInfo = CONTRACT_VERSIONS[stageName];
  return computeContractFingerprint({
    contractName: versionInfo.contractName,
    contractVersion: versionInfo.artifactSchemaVersion || versionInfo.version,
    schemaContent: JSON.stringify({
      format: versionInfo.format,
      outputArtifactName: versionInfo.outputArtifactName,
      requiredHeadings: versionInfo.requiredHeadings || [],
      parserId: versionInfo.parserId,
      artifactSchemaVersion: versionInfo.artifactSchemaVersion || versionInfo.version,
      workflowVersion: versionInfo.workflowVersion || versionInfo.version,
    }),
    // Intentionally blank so prompt/policy phrasing edits never alter the contract fingerprint.
    promptContent: '',
    validatorContent: `${versionInfo.validatorVersion}:${versionInfo.parserId}`,
  });
}

/**
 * Computes a deterministic SHA-256 fingerprint over a set of upstream artifact hashes.
 * Hashes are sorted prior to serialization so input resolution order cannot cause spurious cache misses.
 */
export function computeDependencyFingerprint(parentArtifactHashes: string[]): string {
  const sorted = [...parentArtifactHashes].sort();
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(sorted))
    .digest('hex');
}

/**
 * Computes the canonical SHA-256 hex digest of an artifact's UTF-8 string content.
 */
export function createContentHash(content: string): string {
  return crypto
    .createHash('sha256')
    .update(content)
    .digest('hex');
}
