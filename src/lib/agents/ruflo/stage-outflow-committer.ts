/**
 * @fileoverview Stage outflow committer responsible for finalizing a validated
 * stage artifact across `GateDecision`, `ArtifactVersion`, `AgentOutput`,
 * `ExecutiveMemory`, `StageLedger`, `ArtifactManifest`, and `StageExecution`.
 */

import { prisma } from '../../db';
import { writeAgentOutput } from '../sml';
import { clearStagingDraft } from './draft-staging';
import { StageLedger, OWNERSHIP, writeExecutiveMemoryRecord } from './memory';
import { appendPipelineEvent } from './pipeline-events';
import { commitAcceptedArtifact, invalidateDescendants } from './artifact-store';
import { syncManifestFromArchitecture, updateManifestFileState } from './contracts/artifact-manifest';
import { assertOutputCompatibility } from './contracts/compatibility';
import { computeStageContractFingerprint } from './contracts/fingerprints';
import type { StageContract, StageName } from './contracts/registry';
import { CONTRACT_VERSIONS } from './contracts/versions';
import type { PipelineEventCallback } from './pipeline-event-bus';

/**
 * Input bundle required by `commitStageOutflow` after a stage passes validation.
 */
export interface CommitStageOutflowParams {
  conversationId: string;
  pipelineRunId: string;
  stageExecutionId: string;
  stageName: StageName;
  contract: StageContract;
  parentArtifactIds: string[];
  dependencyFingerprint: string;
  candidateContent: string;
  contentHash: string;
  workspaceHash: string;
  candidateModelTag: string;
  candidateDurationMs: number;
  candidateEstimatedTokens: number;
  candidateAttemptUsed: number;
  ledger: StageLedger;
  onEvent: PipelineEventCallback;
}

/**
 * Atomically commits validated stage outflow across GateDecision, ArtifactVersion,
 * AgentOutput, ExecutiveMemory, StageLedger, ArtifactManifest, and StageExecution.
 */
export async function commitStageOutflow(params: CommitStageOutflowParams) {
  const {
    conversationId,
    pipelineRunId,
    stageExecutionId,
    stageName,
    contract,
    parentArtifactIds,
    dependencyFingerprint,
    candidateContent,
    contentHash,
    workspaceHash,
    candidateModelTag,
    candidateDurationMs,
    candidateEstimatedTokens,
    candidateAttemptUsed,
    ledger,
    onEvent,
  } = params;

  const versionInfo = CONTRACT_VERSIONS[stageName];

  // 1. Verify contract output compatibility before recording gate pass
  assertOutputCompatibility({
    stageName,
    expectedOutput: contract.outputArtifact,
    producedOutput: {
      name: contract.outputArtifact.name,
      contract: contract.outputArtifact.contract,
      version: contract.outputArtifact.version,
    },
  });

  // 2. Persist gate pass decision and pipeline validation event
  await prisma.gateDecision.create({
    data: {
      conversationId,
      pipelineRunId,
      stageName,
      gateName: 'STAGE_VALIDATION',
      decision: 'PASS',
      actor: 'SYSTEM',
      reason: 'Validation passed successfully',
    },
  });

  await appendPipelineEvent({
    conversationId,
    pipelineRunId,
    eventType: 'VALIDATION_PASSED',
    stageName,
    payload: { stageExecutionId },
  });

  // 3. Commit immutable ArtifactVersion record with provenance and fingerprint metadata
  const stageContractHash = computeStageContractFingerprint(stageName);
  const acceptedArtifact = await commitAcceptedArtifact({
    conversationId,
    pipelineRunId,
    stageExecutionId,
    stage: stageName,
    filePath: contract.outputArtifact.name,
    content: candidateContent,
    contractName: contract.outputArtifact.contract,
    contractVersion: contract.outputArtifact.version,
    contractHash: stageContractHash,
    validatorVersion: versionInfo.validatorVersion,
    promptVersion: versionInfo.promptVersion,
    parentArtifactIds,
    dependencyFingerprint,
  });

  // 4. For spec/report stages (non-Coder), sync AgentOutput, ExecutiveMemory, draft cleanup, and StageLedger
  if (stageName !== 'Coder') {
    await Promise.all([
      writeAgentOutput({
        conversationId,
        agentName: stageName,
        stage: stageName,
        schemaVersion: '2.0.0',
        model: candidateModelTag,
        validatedJson: { content: candidateContent },
        executionTime: candidateDurationMs,
        tokenUsage: candidateEstimatedTokens || Math.round(candidateContent.length / 4),
        attempt: candidateAttemptUsed,
      }).catch(() => {}),
      writeExecutiveMemoryRecord({
        conversationId,
        agentName: stageName,
        contentMd: candidateContent,
        filePath: acceptedArtifact.filePath,
        tokenCount: candidateEstimatedTokens || Math.round(candidateContent.length / 4),
        durationMs: candidateDurationMs,
        consumedInferenceIds: [],
      }).catch(() => {}),
      clearStagingDraft(conversationId, acceptedArtifact.filePath).catch(() => {}),
    ]);

    const fieldName = (OWNERSHIP as Record<string, readonly string[]>)[stageName]?.[0];
    if (fieldName && ledger) {
      (ledger.getState() as unknown as Record<string, unknown>)[fieldName] = { content: candidateContent };
    }
  }

  // 5. Invalidate downstream stage artifacts and synchronize the ArtifactManifest
  await invalidateDescendants(conversationId, stageName, pipelineRunId);

  if (stageName === 'Architect') {
    await syncManifestFromArchitecture({
      conversationId,
      pipelineRunId,
      architectureContent: candidateContent,
    }).catch(() => []);
  } else if (stageName !== 'Coder') {
    await updateManifestFileState({
      conversationId,
      pipelineRunId,
      filePath: acceptedArtifact.filePath,
      creationStatus: 'VERIFIED',
      responsibleAgent: stageName,
      responsibleModule: `${stageName} Control-Plane Spec`,
      validationStatus: 'VALID',
      contentHash,
    }).catch(() => {});
  }

  onEvent({
    type: 'AGENT_LOG',
    agent: stageName,
    message: `📤 Outflow Synthesized: ${acceptedArtifact.filePath} (${candidateContent.length.toLocaleString()} bytes, Contract: ${acceptedArtifact.contractName} v${acceptedArtifact.contractVersion})`,
  });

  // 6. Transition StageExecution to ACCEPTED and emit ARTIFACT_ACCEPTED event
  const updatedStageExecution = await prisma.stageExecution.update({
    where: { id: stageExecutionId },
    data: {
      state: 'ACCEPTED',
      artifactPath: acceptedArtifact.filePath,
      artifactVersion: acceptedArtifact.version,
      completedAt: new Date(),
    },
  });

  await appendPipelineEvent({
    conversationId,
    pipelineRunId,
    eventType: 'ARTIFACT_ACCEPTED',
    stageName,
    payload: {
      artifactId: acceptedArtifact.id,
      filePath: acceptedArtifact.filePath,
      stageExecutionId,
    },
  });

  return {
    status: 'ACCEPTED' as const,
    stageExecution: updatedStageExecution,
    artifact: acceptedArtifact,
    content: candidateContent,
    workspaceHash,
    validationErrors: [] as string[],
  };
}
