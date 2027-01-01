/**
 * @fileoverview Single-stage contract execution orchestrator for the Ruflo pipeline.
 *
 * Coordinates pipeline lease verification, accepted upstream input resolution and
 * compatibility checks, `StageExecution` lifecycle persistence, Requirement Traceability
 * Matrix extraction, validation/auto-repair looping, and accepted outflow committing.
 */
import { prisma } from '../../db';
import type { RunAgentRuntimeOptions } from './agent-runner';
import { resolveAcceptedStageInputs } from './artifact-store';
import { assertInputCompatibility } from './contracts/compatibility';
import {
  isValidBaselineDraft,
  shouldAttemptIncrementalBaselinePatch,
} from './contracts/incremental-patch-runner';
import { getStageContract, StageName } from './contracts/registry';
import { extractRequirementTraceabilityMatrix } from './contracts/requirement-traceability';
import { StageLedger } from './memory';
import { appendPipelineEvent } from './pipeline-events';
import { assertPipelineLease } from './pipeline-lease';
import { isPipelineAborted, type PipelineEventCallback } from './pipeline-lifecycle';
import { commitStageOutflow } from './stage-outflow-committer';
import { runStageValidationLoop } from './stage-validation-loop';

export { isValidBaselineDraft, shouldAttemptIncrementalBaselinePatch };

/**
 * Parameters required to execute a single contract-governed Ruflo stage.
 */
export interface ExecuteContractStageParams {
  conversationId: string;
  pipelineRunId: string;
  stageName: StageName;
  attempt?: number;
  userPromptText: string;
  onEvent: PipelineEventCallback;
  ledger: StageLedger;
  leaseOwnerId: string;
  signal?: AbortSignal;
  customUserContent?: string;
  targetFile?: string;
  runtimeToolOptions?: Partial<RunAgentRuntimeOptions>;
}

/**
 * Orchestrates single-stage execution cleanly:
 * Resolve Inflow -> Validate & Auto-Repair Candidate -> Commit Accepted Outflow.
 */
export async function executeContractStage(params: ExecuteContractStageParams) {
  const {
    conversationId,
    pipelineRunId,
    stageName,
    userPromptText,
    onEvent,
    ledger,
    leaseOwnerId,
    signal,
    customUserContent,
    targetFile,
    runtimeToolOptions,
  } = params;

  const contract = getStageContract(stageName);
  // Verify lease ownership before reading state or starting a new StageExecution row.
  await assertPipelineLease(conversationId, leaseOwnerId);

  const previousExecs = await prisma.stageExecution.count({
    where: { pipelineRunId, stageName },
  });
  const attempt = previousExecs + 1;

  // Resolve ACCEPTED upstream artifacts and verify contract/version policy before execution.
  const resolvedInputs = await resolveAcceptedStageInputs({
    conversationId,
    pipelineRunId,
    stageName,
  });

  assertInputCompatibility({
    stageName,
    requiredInputs: contract.inputArtifacts,
    resolvedInputs: resolvedInputs.inputDetails,
  });

  const stageExecution = await prisma.stageExecution.create({
    data: {
      conversationId,
      pipelineRunId,
      stageName,
      attempt,
      state: 'RUNNING',
      startedAt: new Date(),
    },
  });

  await appendPipelineEvent({
    conversationId,
    pipelineRunId,
    eventType: 'STAGE_STARTED',
    stageName,
    payload: { attempt, inputArtifacts: resolvedInputs.artifactIds, stageExecutionId: stageExecution.id },
  });

  if (isPipelineAborted(conversationId, signal)) {
    throw new Error(`Stage execution for ${stageName} was aborted by signal.`);
  }

  const inputNames = Object.keys(resolvedInputs.inputs);
  const totalInflowChars = Object.values(resolvedInputs.inputs).reduce((sum, content) => sum + content.length, 0);
  const inflowSummary =
    inputNames.length > 0
      ? `📥 Inflow Context: [${inputNames.join(', ')}] (${totalInflowChars.toLocaleString()} chars)`
      : `📥 Inflow Context: Natural User Prompt (${userPromptText.length.toLocaleString()} chars)`;

  onEvent({
    type: 'AGENT_LOG',
    agent: stageName,
    message: inflowSummary,
  });

  try {
    // Best-effort refresh of the Requirement Traceability Matrix from prompt and early specs.
    await extractRequirementTraceabilityMatrix({
      conversationId,
      pipelineRunId,
      userPrompt: userPromptText,
      planMd: resolvedInputs.inputs['plan.md'],
      requirementsMd: resolvedInputs.inputs['requirements.md'],
    }).catch(() => []);

    const validated = await runStageValidationLoop({
      conversationId,
      pipelineRunId,
      stageExecutionId: stageExecution.id,
      stageName,
      attempt,
      contract,
      resolvedInputs: resolvedInputs.inputs,
      userPromptText,
      customUserContent,
      targetFile,
      ledger,
      onEvent,
      signal,
      runtimeToolOptions,
    });

    // Re-check abort signal and pipeline lease immediately before committing accepted outflow.
    if (signal?.aborted) {
      throw new Error(`Stage execution for ${stageName} was aborted by signal.`);
    }
    await assertPipelineLease(conversationId, leaseOwnerId);

    return await commitStageOutflow({
      conversationId,
      pipelineRunId,
      stageExecutionId: stageExecution.id,
      stageName,
      contract,
      parentArtifactIds: resolvedInputs.artifactIds,
      dependencyFingerprint: resolvedInputs.dependencyFingerprint,
      candidateContent: validated.candidateContent,
      contentHash: validated.contentHash,
      workspaceHash: validated.workspaceHash,
      candidateModelTag: validated.candidateModelTag,
      candidateDurationMs: validated.candidateDurationMs,
      candidateEstimatedTokens: validated.candidateEstimatedTokens,
      candidateAttemptUsed: validated.candidateAttemptUsed,
      ledger,
      onEvent,
    });
  } catch (error: unknown) {
    // Persist FAILED state on StageExecution before rethrowing to caller/self-healer.
    const errMessage = error instanceof Error ? error.message : String(error);
    await prisma.stageExecution
      .update({
        where: { id: stageExecution.id },
        data: {
          state: 'FAILED',
          validationErrors: errMessage,
          completedAt: new Date(),
        },
      })
      .catch(() => {});

    throw error;
  }
}
