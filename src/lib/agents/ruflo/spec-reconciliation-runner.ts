/**
 * @fileoverview Post-System specification reconciliation gate runner.
 * Detects contradictions across `plan.md`, `requirements.md`, `architecture.md`,
 * and `backend_spec.md`, arbitrates bounded fixes, re-executes invalidated stages
 * inside a two-phase reconciliation transaction, and rolls back on failure.
 */

import crypto from 'crypto';
import { executeContractStage } from './contract-executor';
import type { StageName } from './contracts/registry';
import type { StageLedger } from './memory';
import type { PipelineEventCallback } from './pipeline-event-bus';
import { arbitrateSpecificationContradiction } from './spec-arbitrator';
import { extractProjectContract, validateProjectContract } from './spec-contract';
import {
  abortReconciliationTransaction,
  commitReconciliationTransaction,
  detectSpecificationOscillation,
  prepareReconciliationTransaction,
} from './spec-reconciliation-coordinator';
import { readVirtualFile } from './vfs';

/**
 * Input parameters for executing the post-System `runSpecReconciliationGate`.
 */
export interface RunSpecReconciliationGateParams {
  conversationId: string;
  pipelineRunId: string;
  userPrompt: string;
  ledger: StageLedger;
  leaseOwnerId: string;
  signal: AbortSignal;
  emit: PipelineEventCallback;
}

/**
 * Specification Contradiction Reconciliation Gate executed after System stage.
 * Detects cross-spec contradictions (plan, requirements, architecture, backend_spec),
 * arbitrates a bounded fix, executes transactional regeneration, and rolls back on failure.
 */
export async function runSpecReconciliationGate(
  params: RunSpecReconciliationGateParams
): Promise<void> {
  const { conversationId, pipelineRunId, userPrompt, ledger, leaseOwnerId, signal, emit } = params;

  let specReconciliationCycle = 0;
  const MAX_SPEC_RECONCILIATION_CYCLES = 2;
  const reconciliationHistory: Array<{ targetStage: string; selectedApproach: string; fingerprint: string }> = [];

  while (specReconciliationCycle <= MAX_SPEC_RECONCILIATION_CYCLES) {
    // Re-read all upstream spec artifacts and re-validate the extracted contract
    const [planMd, reqsMd, archMd, backendMd] = await Promise.all([
      readVirtualFile(conversationId, 'plan.md'),
      readVirtualFile(conversationId, 'requirements.md'),
      readVirtualFile(conversationId, 'architecture.md'),
      readVirtualFile(conversationId, 'backend_spec.md'),
    ]);

    const currentSpecs = {
      'plan.md': planMd || '',
      'requirements.md': reqsMd || '',
      'architecture.md': archMd || '',
      'backend_spec.md': backendMd || '',
    };

    const extractedContract = extractProjectContract(currentSpecs);
    const contractValidation = validateProjectContract(extractedContract);

    if (contractValidation.valid) {
      if (specReconciliationCycle > 0) {
        emit({
          type: 'SPECIFICATION_RECONCILED',
          agent: 'System',
          message: `Specification contradiction successfully resolved on cycle ${specReconciliationCycle}.`,
        });
      }
      return;
    }

    specReconciliationCycle++;
    if (specReconciliationCycle > MAX_SPEC_RECONCILIATION_CYCLES) {
      const fatalErr = `Specification Contradiction Gate Failed after ${MAX_SPEC_RECONCILIATION_CYCLES} reconciliation cycles: ${contractValidation.errors.join('; ')}`;
      emit({ type: 'PIPELINE_ERROR', message: fatalErr });
      throw new Error(fatalErr);
    }

    // Hash sorted contradiction errors to track identical cycles for oscillation detection
    const fingerprint = crypto
      .createHash('sha256')
      .update(contractValidation.errors.sort().join('::'))
      .digest('hex');

    emit({
      type: 'SPECIFICATION_CONTRADICTION_DETECTED',
      agent: 'System',
      message: `Specification contradiction caught (Cycle ${specReconciliationCycle}/${MAX_SPEC_RECONCILIATION_CYCLES}). Initiating arbitration...`,
      data: { errors: contractValidation.errors },
    });

    const decision = await arbitrateSpecificationContradiction({
      userPromptText: userPrompt,
      specs: currentSpecs,
      contract: extractedContract,
      validationErrors: contractValidation.errors,
      signal,
    });

    if (detectSpecificationOscillation(reconciliationHistory, { ...decision, fingerprint })) {
      const oscErr = `Specification Reconciliation Aborted: Oscillation detected on cycle ${specReconciliationCycle}. System halted to prevent infinite loop.`;
      emit({ type: 'PIPELINE_ERROR', message: oscErr });
      throw new Error(oscErr);
    }
    reconciliationHistory.push({ ...decision, fingerprint });

    // Phase 1: Lock and snapshot VFS before re-executing the target stage
    const tx = await prepareReconciliationTransaction({
      conversationId,
      pipelineRunId,
      cycleNumber: specReconciliationCycle,
      leaseOwnerId,
      targetStage: decision.targetStage as StageName,
      selectedApproach: decision.selectedApproach,
      directive: decision.reconciliationDirective,
      fingerprint,
      validationErrors: contractValidation.errors,
    });

    emit({
      type: 'SPECIFICATION_RECONCILING',
      agent: decision.targetStage,
      message: `Re-executing ${decision.targetStage} with reconciliation directive: ${decision.selectedApproach}`,
      data: { directive: decision.reconciliationDirective },
    });

    try {
      await executeContractStage({
        conversationId,
        pipelineRunId,
        stageName: decision.targetStage as StageName,
        userPromptText: userPrompt,
        onEvent: emit,
        ledger,
        leaseOwnerId,
        signal,
        customUserContent: decision.reconciliationDirective,
      });

      // Upgrading architecture.md invalidates downstream backend_spec.md, so cascade System
      if (decision.targetStage === 'Architect') {
        emit({
          type: 'SPECIFICATION_RECONCILING',
          agent: 'System',
          message: 'Cascading regeneration: Re-executing System to align with updated architecture.md',
        });
        await executeContractStage({
          conversationId,
          pipelineRunId,
          stageName: 'System',
          userPromptText: userPrompt,
          onEvent: emit,
          ledger,
          leaseOwnerId,
          signal,
        });
      }

      const [postPlan, postReqs, postArch, postBackend] = await Promise.all([
        readVirtualFile(conversationId, 'plan.md'),
        readVirtualFile(conversationId, 'requirements.md'),
        readVirtualFile(conversationId, 'architecture.md'),
        readVirtualFile(conversationId, 'backend_spec.md'),
      ]);

      const postContract = extractProjectContract({
        'plan.md': postPlan || '',
        'requirements.md': postReqs || '',
        'architecture.md': postArch || '',
        'backend_spec.md': postBackend || '',
      });

      const postValidation = validateProjectContract(postContract);

      if (postValidation.valid) {
        // Phase 2 (Commit): Finalize reconciliation and flush VFS to disk
        await commitReconciliationTransaction(tx);
        emit({
          type: 'SPECIFICATION_RECONCILED',
          agent: 'System',
          message: `Specification contradiction successfully reconciled on cycle ${specReconciliationCycle}.`,
        });
        return;
      }

      // Phase 2 (Abort): Roll back VFS snapshot if contradictions persist after regeneration
      await abortReconciliationTransaction(tx, postValidation.errors.join('; '));
      if (specReconciliationCycle >= MAX_SPEC_RECONCILIATION_CYCLES) {
        const fatalErr = `Specification Contradiction Gate Failed after ${MAX_SPEC_RECONCILIATION_CYCLES} reconciliation cycles: ${postValidation.errors.join('; ')}`;
        emit({ type: 'PIPELINE_ERROR', message: fatalErr });
        throw new Error(fatalErr);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await abortReconciliationTransaction(tx, msg);
      throw err;
    }
  }
}
