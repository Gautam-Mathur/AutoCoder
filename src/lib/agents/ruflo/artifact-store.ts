/**
 * @file Versioned artifact store and VFS projection reconciler for Ruflo pipeline stages.
 * Persists accepted stage artifacts in PostgreSQL/Prisma, projects them to the VFS with
 * hash verification, invalidates superseded descendants/memory/continuity, and resolves
 * dependency-fingerprinted stage inputs and reusable cached artifacts.
 */
import { prisma } from '../../db';
import {
  createContentHash,
  computeDependencyFingerprint,
  computeStageContractFingerprint,
} from './contracts/fingerprints';
import { getStageContract, STAGE_CONTRACTS } from './contracts/registry';
import { getDescendantStages } from './contracts/stage-graph';
import { assertArtifactFreshForStage } from './contracts/compatibility';
import {
  writeVirtualFile,
  readVirtualFile,
  generateWorkspaceManifest,
  loadAuthorizedFileSet,
} from './vfs';
import { extractEmbeddedWorkspaceHash } from './workspace-policy';
import { StageName, CONTRACT_VERSIONS } from './contracts/versions';
import {
  cascadeInvalidateSupersededArtifact,
  extractAndPersistStageFindings,
} from './memory-storage';
import { invalidateContinuityBySource } from './continuity/agent-continuity';

/**
 * Looks up the canonical contract name for a stage from `CONTRACT_VERSIONS`.
 *
 * @param stageName - Ruflo stage identifier.
 * @returns Registered contract name.
 * @throws Error if the stage is not registered in `CONTRACT_VERSIONS`.
 */
export function getExpectedContractName(stageName: string): string {
  const stage = stageName as StageName;
  const versionInfo = CONTRACT_VERSIONS[stage];
  if (!versionInfo) {
    throw new Error(`Canonical Contract Error: Unknown stage "${stageName}" in contract registry.`);
  }
  return versionInfo.contractName;
}

/**
 * Looks up the canonical contract version string for a stage from `CONTRACT_VERSIONS`.
 *
 * @param stageName - Ruflo stage identifier.
 * @returns Semantic version string of the stage's output contract.
 * @throws Error if the stage is not registered in `CONTRACT_VERSIONS`.
 */
export function getExpectedContractVersion(stageName: string): string {
  const stage = stageName as StageName;
  const versionInfo = CONTRACT_VERSIONS[stage];
  if (!versionInfo) {
    throw new Error(`Canonical Contract Error: Unknown stage "${stageName}" in contract registry.`);
  }
  return versionInfo.version;
}

/**
 * Input payload for committing a validated stage output via {@link commitAcceptedArtifact}.
 */
export interface CommitArtifactParams {
  conversationId: string;
  pipelineRunId: string;
  stageExecutionId?: string;
  stage: string;
  filePath: string;
  content: string;
  contractName?: string;
  contractVersion?: string;
  contractHash?: string;
  validatorVersion?: string;
  promptVersion?: string;
  parentArtifactIds?: string[];
  dependencyFingerprint?: string;
}

/**
 * Atomically supersedes any prior `ACCEPTED` artifact for `filePath`, records a new
 * versioned `ArtifactVersion` in `PENDING` projection state, materializes it to the VFS,
 * verifies the projected content hash, marks it `SYNCED`, and triggers cascade invalidation
 * and stage-finding extraction.
 *
 * @param params - Artifact metadata and content to commit.
 * @returns Updated `ArtifactVersion` record with `projectionStatus: 'SYNCED'`.
 * @throws Error on contract mismatch or VFS projection hash mismatch (marking status `'FAILED'`).
 */
export async function commitAcceptedArtifact(params: CommitArtifactParams) {
  const contentHash = createContentHash(params.content);
  // Ignore caller-supplied contractHash if it accidentally equals contentHash; fall back to stage fingerprint
  const resolvedContractHash =
    params.contractHash && params.contractHash !== contentHash
      ? params.contractHash
      : computeStageContractFingerprint(params.stage as StageName);

  const stageName = params.stage as StageName;
  const expectedContractName = getExpectedContractName(stageName);

  if (params.contractName && params.contractName !== expectedContractName) {
    throw new Error(
      `Canonical Contract Conflict: Caller supplied contract name "${params.contractName}" for stage "${params.stage}", but canonical contract registry mandates "${expectedContractName}".`
    );
  }
  const resolvedContractName = expectedContractName;

  const expectedContractVersion = getExpectedContractVersion(stageName);
  const resolvedContractVersion = params.contractVersion || expectedContractVersion;
  const versionInfo = CONTRACT_VERSIONS[stageName];
  const resolvedValidatorVersion = params.validatorVersion || versionInfo?.validatorVersion || '1.2.0';
  const resolvedPromptVersion = params.promptVersion || versionInfo?.promptVersion || '1.2.0';

  const created = await prisma.$transaction(async (tx) => {
    const latest = await tx.artifactVersion.findFirst({
      where: {
        conversationId: params.conversationId,
        filePath: params.filePath,
      },
      orderBy: {
        version: 'desc',
      },
    });

    const version = (latest?.version ?? 0) + 1;

    if (latest) {
      await tx.artifactVersion.updateMany({
        where: {
          conversationId: params.conversationId,
          filePath: params.filePath,
          state: 'ACCEPTED',
        },
        data: { state: 'SUPERSEDED' },
      });
    }

    return tx.artifactVersion.create({
      data: {
        conversationId: params.conversationId,
        pipelineRunId: params.pipelineRunId,
        stageExecutionId: params.stageExecutionId,
        stageName: params.stage,
        filePath: params.filePath,
        version,
        contentHash,
        content: params.content,
        contractName: resolvedContractName,
        contractVersion: resolvedContractVersion,
        contractHash: resolvedContractHash,
        validatorVersion: resolvedValidatorVersion,
        promptVersion: resolvedPromptVersion,
        parentArtifactIds: params.parentArtifactIds ? JSON.stringify(params.parentArtifactIds) : undefined,
        dependencyFingerprint: params.dependencyFingerprint,
        state: 'ACCEPTED',
        projectionStatus: 'PENDING',
      },
    });
  });

  // Materialize to VFS workspace projection and verify projection integrity
  try {
    await writeVirtualFile(params.conversationId, params.filePath, params.content, {
      pipelineRunId: params.pipelineRunId,
      allowControlPlane: true,
    });
    const projectedContent = await readVirtualFile(params.conversationId, params.filePath);
    if (projectedContent === null || createContentHash(projectedContent) !== contentHash) {
      throw new Error(`VFS projection hash mismatch for "${params.filePath}".`);
    }

    const updatedArtifact = await prisma.artifactVersion.update({
      where: { id: created.id },
      data: { projectionStatus: 'SYNCED' },
    });

    // Best-effort post-commit invalidation of descendant memory/continuity and finding extraction
    try {
      const descendantStages = getDescendantStages(params.stage as StageName);
      const descendantSourceIds = descendantStages
        .map((st) => STAGE_CONTRACTS[st as keyof typeof STAGE_CONTRACTS]?.outputArtifact?.name)
        .filter((fp): fp is string => Boolean(fp));

      cascadeInvalidateSupersededArtifact({
        conversationId: params.conversationId,
        sourceId: params.filePath,
        newHash: contentHash,
        descendantSourceIds,
        reason: `Stage '${params.stage}' committed accepted artifact '${params.filePath}' (${contentHash.slice(0, 8)}).`,
      });
      invalidateContinuityBySource({
        conversationId: params.conversationId,
        sourceFilePath: params.filePath,
      });

      extractAndPersistStageFindings({
        conversationId: params.conversationId,
        pipelineRunId: params.pipelineRunId,
        stageName: params.stage,
        sourceId: params.filePath,
        content: params.content,
      });
    } catch {}

    return updatedArtifact;
  } catch (err: any) {
    await prisma.artifactVersion
      .update({
        where: { id: created.id },
        data: { projectionStatus: 'FAILED' },
      })
      .catch(() => {});
    throw err;
  }
}

/**
 * Re-projects all `ACCEPTED` artifacts for a conversation whose `projectionStatus` is
 * `'PENDING'` or `'FAILED'` into the VFS and verifies their hashes.
 *
 * @param conversationId - Target conversation identifier.
 * @returns Count of successfully reconciled artifacts.
 * @throws Error if any VFS projection still fails hash verification.
 */
export async function reconcilePendingProjections(conversationId: string): Promise<number> {
  const unsynced = await prisma.artifactVersion.findMany({
    where: {
      conversationId,
      state: 'ACCEPTED',
      projectionStatus: { in: ['PENDING', 'FAILED'] },
    },
    orderBy: { version: 'asc' },
  });

  let reconciledCount = 0;
  for (const art of unsynced) {
    await writeVirtualFile(conversationId, art.filePath, art.content, {
      pipelineRunId: art.pipelineRunId,
      allowControlPlane: true,
    });
    const projected = await readVirtualFile(conversationId, art.filePath);
    if (projected !== null && createContentHash(projected) === art.contentHash) {
      await prisma.artifactVersion.update({
        where: { id: art.id },
        data: { projectionStatus: 'SYNCED' },
      });
      reconciledCount++;
    } else {
      await prisma.artifactVersion.update({
        where: { id: art.id },
        data: { projectionStatus: 'FAILED' },
      });
      throw new Error(`Failed to reconcile VFS projection for artifact "${art.filePath}" (id: ${art.id}).`);
    }
  }

  return reconciledCount;
}

/**
 * Metadata and content for a resolved upstream input artifact.
 */
export interface InputDetail {
  contractName: string;
  contractVersion: string;
  content: string;
  status: string;
}

/**
 * Aggregated upstream inputs and computed dependency fingerprint for a pipeline stage.
 */
export interface ResolvedStageInputs {
  inputs: Record<string, string>;
  inputDetails: Record<string, InputDetail>;
  artifactIds: string[];
  dependencyFingerprint: string;
  warnings?: string[];
  missingOptionalInputs?: Array<{
    name: string;
    contract: string;
    missingBehaviour: 'WARN' | 'USE_FALLBACK';
    assumption: string;
  }>;
}

/**
 * Loads all declared `inputArtifacts` for `stageName` in `ACCEPTED` state, reconciles
 * any `PENDING` VFS projections, verifies stored content hashes, and computes the stage's
 * combined `dependencyFingerprint`.
 *
 * @param params - Conversation, optional run scope, stage name, and cross-run reuse flag.
 * @returns Resolved input contents, metadata, artifact IDs, dependency fingerprint, and optional warnings.
 * @throws Error when a required (`BLOCK`) input is missing, unsynced, or fails hash verification.
 */
export async function resolveAcceptedStageInputs(params: {
  conversationId: string;
  pipelineRunId?: string;
  stageName: string;
  allowCrossRunReuse?: boolean;
}): Promise<ResolvedStageInputs> {
  const contract = getStageContract(params.stageName);
  const inputs: Record<string, string> = {};
  const inputDetails: Record<string, InputDetail> = {};
  const artifactIds: string[] = [];
  const depHashes: string[] = [];
  const warnings: string[] = [];
  const missingOptionalInputs: NonNullable<ResolvedStageInputs['missingOptionalInputs']> = [];

  for (const inputDef of contract.inputArtifacts) {
    const whereCondition: any = {
      conversationId: params.conversationId,
      filePath: inputDef.name,
      state: 'ACCEPTED',
    };

    if (params.pipelineRunId && !params.allowCrossRunReuse) {
      whereCondition.pipelineRunId = params.pipelineRunId;
    }

    let artifact = await prisma.artifactVersion.findFirst({
      where: whereCondition,
      orderBy: {
        version: 'desc',
      },
    });

    if (!artifact) {
      const missingBehaviour = inputDef.missingBehaviour || 'BLOCK';
      if (missingBehaviour === 'WARN' || missingBehaviour === 'USE_FALLBACK') {
        const assumption = `[AGENT_ASSUMPTION | OVERRIDABLE] Optional/conditional artifact '${inputDef.name}' (${inputDef.contract}) is absent for stage '${params.stageName}'; rely on architecture/workspace evidence and do not fabricate unneeded layers.`;
        warnings.push(assumption);
        missingOptionalInputs.push({
          name: inputDef.name,
          contract: inputDef.contract,
          missingBehaviour,
          assumption,
        });
        depHashes.push(`${inputDef.name}:missing:${missingBehaviour}`);
        continue;
      }
      throw new Error(
        `Required input artifact '${inputDef.name}' for stage '${params.stageName}' was not found in ACCEPTED state.`
      );
    }

    if ((artifact as any).projectionStatus && (artifact as any).projectionStatus !== 'SYNCED') {
      if ((artifact as any).projectionStatus === 'PENDING') {
        await reconcilePendingProjections(params.conversationId);
        artifact = await prisma.artifactVersion.findUnique({ where: { id: artifact.id } });
      }
      if (!artifact || (artifact as any).projectionStatus !== 'SYNCED') {
        throw new Error(
          `Required input artifact '${inputDef.name}' for stage '${params.stageName}' has unsynced projectionStatus '${(artifact as any)?.projectionStatus}'.`
        );
      }
    }

    // Verify content hash integrity
    const computedHash = createContentHash(artifact.content);
    if (artifact.contentHash && artifact.contentHash !== computedHash) {
      throw new Error(
        `Artifact hash mismatch for '${inputDef.name}': stored ${artifact.contentHash} vs computed ${computedHash}`
      );
    }

    inputs[inputDef.name] = artifact.content;
    inputDetails[inputDef.name] = {
      contractName: artifact.contractName || inputDef.contract,
      contractVersion: artifact.contractVersion || '1.0.0',
      content: artifact.content,
      status: artifact.state,
    };
    artifactIds.push(artifact.id);
    depHashes.push(`${artifact.filePath}:${artifact.version}:${artifact.contentHash || computedHash}`);
  }

  const dependencyFingerprint = computeDependencyFingerprint(depHashes);

  return {
    inputs,
    inputDetails,
    artifactIds,
    dependencyFingerprint,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(missingOptionalInputs.length > 0 ? { missingOptionalInputs } : {}),
  };
}

/**
 * Marks all `ACCEPTED` artifacts owned by stages downstream of `stageName` as `'INVALIDATED'`
 * within the given pipeline run.
 *
 * @param conversationId - Target conversation identifier.
 * @param stageName - Upstream stage whose descendants should be invalidated.
 * @param pipelineRunId - Pipeline run scope.
 * @returns Number of artifact version rows transitioned to `'INVALIDATED'`.
 */
export async function invalidateDescendants(
  conversationId: string,
  stageName: StageName,
  pipelineRunId: string
): Promise<number> {
  const descendants = getDescendantStages(stageName);
  if (descendants.length === 0) return 0;

  const descendantFilePaths: string[] = [];
  for (const st of descendants) {
    const reg = STAGE_CONTRACTS[st as keyof typeof STAGE_CONTRACTS];
    if (reg?.outputArtifact?.name) {
      descendantFilePaths.push(reg.outputArtifact.name);
    }
  }

  if (descendantFilePaths.length === 0) return 0;

  const updated = await prisma.artifactVersion.updateMany({
    where: {
      conversationId,
      pipelineRunId,
      filePath: { in: descendantFilePaths },
      state: 'ACCEPTED',
    },
    data: { state: 'INVALIDATED' },
  });

  return updated.count;
}

/**
 * Searches for an existing `ACCEPTED` output artifact for `stageName` in the same run
 * that matches exact dependency fingerprint, contract/prompt/validator versions, and
 * (for verification/audit stages) the current workspace hash.
 *
 * @param params - Expected fingerprints, versions, and optional current workspace hash.
 * @returns Reusable `ArtifactVersion` record if valid, or `null` if regeneration is needed.
 */
export async function findReusableAcceptedArtifact(params: {
  conversationId: string;
  stageName: StageName;
  pipelineRunId: string;
  expectedDependencyFingerprint: string;
  expectedContractVersion: string;
  expectedPromptVersion: string;
  expectedValidatorVersion: string;
  currentWorkspaceHash?: string;
}) {
  const reg = STAGE_CONTRACTS[params.stageName as keyof typeof STAGE_CONTRACTS];
  if (!reg?.outputArtifact?.name) return null;

  const artifact = await prisma.artifactVersion.findFirst({
    where: {
      conversationId: params.conversationId,
      pipelineRunId: params.pipelineRunId,
      filePath: reg.outputArtifact.name,
      state: 'ACCEPTED',
    },
    orderBy: { version: 'desc' },
  });

  if (!artifact) return null;

  if (
    artifact.dependencyFingerprint !== params.expectedDependencyFingerprint ||
    artifact.contractVersion !== params.expectedContractVersion ||
    artifact.promptVersion !== params.expectedPromptVersion ||
    artifact.validatorVersion !== params.expectedValidatorVersion
  ) {
    return null;
  }

  if (['Tester', 'Security', 'Reviewer'].includes(params.stageName)) {
    const embedded = extractEmbeddedWorkspaceHash(params.stageName, artifact.content);
    if (!embedded || (params.currentWorkspaceHash && embedded !== params.currentWorkspaceHash)) {
      return null;
    }
  }

  return artifact;
}

/**
 * Recomputes `workspace.manifest.json` after a `Debugger` patch, commits it as the latest
 * `ACCEPTED` `Coder` artifact, and invalidates downstream verification/audit stages.
 *
 * @param conversationId - Target conversation identifier.
 * @param pipelineRunId - Active pipeline run identifier.
 * @param debuggerStageExecutionId - StageExecution ID of the `Debugger` pass that mutated the workspace.
 * @returns Newly committed `workspace.manifest.json` `ArtifactVersion`.
 */
export async function refreshCoderWorkspaceManifest(
  conversationId: string,
  pipelineRunId: string,
  debuggerStageExecutionId: string
) {
  const authorized = await loadAuthorizedFileSet(conversationId, pipelineRunId);
  const manifest = await generateWorkspaceManifest(conversationId, debuggerStageExecutionId, authorized);
  const content = JSON.stringify(manifest, null, 2);

  const resolved = await resolveAcceptedStageInputs({
    conversationId,
    pipelineRunId,
    stageName: 'Coder',
  });

  const coderReg = STAGE_CONTRACTS.Coder;

  const artifact = await commitAcceptedArtifact({
    conversationId,
    pipelineRunId,
    stageExecutionId: debuggerStageExecutionId,
    stage: 'Coder',
    filePath: 'workspace.manifest.json',
    content,
    contractName: coderReg.outputArtifact.contract,
    contractVersion: coderReg.outputArtifact.version,
    contractHash: computeStageContractFingerprint('Coder'),
    validatorVersion: '1.2.0',
    promptVersion: '1.2.0',
    parentArtifactIds: resolved.artifactIds,
    dependencyFingerprint: resolved.dependencyFingerprint,
  });

  await invalidateDescendants(conversationId, 'Coder', pipelineRunId);

  return artifact;
}


/**
 * Retrieves the highest-version `ACCEPTED` artifact for a given file path in a conversation.
 *
 * @param conversationId - Target conversation identifier.
 * @param filePath - Canonical artifact file path (e.g., `'architecture.md'`).
 * @returns Latest accepted `ArtifactVersion` record, or `null`.
 */
export async function getLatestAcceptedArtifact(conversationId: string, filePath: string) {
  return prisma.artifactVersion.findFirst({
    where: {
      conversationId,
      filePath,
      state: 'ACCEPTED',
    },
    orderBy: {
      version: 'desc',
    },
  });
}

/**
 * Loads all `ACCEPTED` artifacts for a conversation into a `filePath -> content` map
 * ordered from oldest to newest version so newer versions overwrite older ones.
 *
 * @param conversationId - Target conversation identifier.
 * @param currentStage - Invoking stage name (kept for call-site clarity).
 * @returns Record mapping each artifact file path to its latest accepted content.
 */
export async function buildArtifactContext(conversationId: string, currentStage: string): Promise<Record<string, string>> {
  const accepted = await prisma.artifactVersion.findMany({
    where: {
      conversationId,
      state: 'ACCEPTED',
    },
    orderBy: {
      version: 'asc',
    },
  });

  const context: Record<string, string> = {};
  for (const item of accepted) {
    context[item.filePath] = item.content;
  }
  return context;
}
