/**
 * @fileoverview Canonical Repair Coordinator orchestrating the closed-loop
 * `Tester -> Debugger -> Coder -> Tester` verification and surgical repair workflow.
 * Enforces persisted verification provenance, trajectory halting (oscillation /
 * diminishing returns / cycle budget), authorized file scope, and canonical repair context.
 */

import path from 'path';
import { findLatestVerificationRun } from './verification-repo';
import { computeWorkspaceFingerprint } from './workspace-fingerprint';
import {
  type AuthorizedFileSet,
  isControlPlaneArtifact,
  loadAuthorizedFileSet,
  normalizeProjectPath,
} from './workspace-policy';
import { readVirtualFile, listVirtualFiles } from './vfs';
import { markMemoryStaleBySource, writeMemoryRecord } from './memory-storage';
import {
  type CoordinateRepairParams,
  type RepairHistoryRecord,
  type DiagnosticFingerprint,
  isRepairSuccessful,
} from './repair-types';
import {
  normalizeFailures,
  validateRepairPlan,
  extractRepairPlanFromDebuggerOutput,
  computeDiagnosticFingerprint,
  analyzeRepairTrajectory,
} from './repair-plan-engine';
import {
  buildCompactLineDiff,
  resolveCanonicalRepairContext,
} from './repair-context-resolver';

export * from './repair-types';
export * from './repair-durability-budget';
export * from './repair-plan-engine';
export * from './repair-context-resolver';

/**
 * The Canonical Repair Coordinator owning Tester -> Debugger -> Coder -> Tester lifecycle.
 * Iterates up to `maxCycles`, halting immediately on pass, trajectory stall, or policy violation.
 */
export async function coordinateRepair(params: CoordinateRepairParams): Promise<void> {
  const {
    conversationId,
    pipelineRunId,
    executeStageFn,
    emit,
    maxCycles = 10,
    requirePersistedVerification = false,
  } = params;
  if (maxCycles < 1) {
    throw new Error(`Invalid maxCycles (${maxCycles}): repair coordinator requires at least 1 verification cycle.`);
  }
  const repairHistory: RepairHistoryRecord[] = [];
  const diagnosticHistory: DiagnosticFingerprint[] = [];
  const priorDiffsByFile = new Map<string, string>();

  for (let cycle = 1; cycle <= maxCycles; cycle++) {
    // 1. Run Tester
    emit({
      type: 'AGENT_START',
      agent: 'Tester',
      message: `Running deterministic workspace verification cycle ${cycle}/${maxCycles}...`,
    });

    const testerResult = await executeStageFn('Tester');
    const testerAccepted =
      testerResult &&
      (testerResult.status === 'ACCEPTED' || testerResult.stageExecution?.state === 'ACCEPTED');

    if (!testerAccepted) {
      throw new Error(`Tester execution failed on cycle ${cycle}.`);
    }

    // Parse report outcome headers; PASS must not coexist with FAIL or INCOMPLETE
    const reportPass =
      /###\s*Result\s*\r?\n\s*PASS\b/i.test(testerResult.content || '') &&
      !/###\s*Result\s*\r?\n\s*FAIL\b/i.test(testerResult.content || '') &&
      !/###\s*Result\s*\r?\n\s*INCOMPLETE\b/i.test(testerResult.content || '');

    const embeddedRunIdMatch = (testerResult.content || '').match(
      /###\s*Verification Run ID\s*\r?\n\s*(\S+)/i
    );
    const expectedRunId: string | undefined =
      testerResult.verificationRunId || (embeddedRunIdMatch ? embeddedRunIdMatch[1].trim() : undefined);

    const latestVerification = await findLatestVerificationRun(conversationId, pipelineRunId);

    // Enforce persisted verification when explicitly requested or when run evidence is present
    const mustEnforcePersistedVerification =
      requirePersistedVerification || Boolean(expectedRunId) || Boolean(latestVerification);

    let isPass = reportPass;

    if (mustEnforcePersistedVerification) {
      if (!latestVerification) {
        throw new Error(
          `Tester integrity error on cycle ${cycle}: no persisted VerificationRun exists for pipeline ${pipelineRunId}.`
        );
      }

      if (expectedRunId && latestVerification.id !== expectedRunId) {
        throw new Error(
          `Tester integrity error on cycle ${cycle}: latest VerificationRun (${latestVerification.id}) does not match report Verification Run ID (${expectedRunId}).`
        );
      }

      // Confirm the verified workspace hash matches the live workspace fingerprint
      const currentWorkspaceVersion = await computeWorkspaceFingerprint(conversationId);
      if (latestVerification.workspaceHash !== currentWorkspaceVersion) {
        throw new Error(
          `Tester integrity error on cycle ${cycle}: VerificationRun workspace hash is stale.`
        );
      }

      if (reportPass !== latestVerification.success) {
        throw new Error(
          `Tester integrity error on cycle ${cycle}: report result does not match persisted VerificationRun.success.`
        );
      }

      const repairEvidenceOk = isRepairSuccessful({
        planValid: true,
        allChangesAuthorized: true,
        testerWorkspaceVersion: latestVerification.workspaceHash,
        postRepairWorkspaceVersion: currentWorkspaceVersion,
        requiredChecks: [{ name: 'deterministic_tester', status: latestVerification.success ? 'passed' : 'failed' }],
        unresolvedOriginalFailureIds: latestVerification.success ? [] : ['UNRESOLVED_VERIFICATION_FAILURE'],
        acceptedRunId: latestVerification.pipelineRunId,
        pipelineRunId,
        acceptedWorkspaceVersion: currentWorkspaceVersion,
      });

      isPass = reportPass && latestVerification.success && repairEvidenceOk;
    }

    if (isPass) {
      // Invalidate any lingering failure finding in memory once verification passes
      try {
        markMemoryStaleBySource({
          conversationId,
          sourceId: 'latest-tester-failure',
          reason: `Resolved by passing VerificationRun on cycle ${cycle}.`,
        });
      } catch {}
      emit({
        type: 'AGENT_LOG',
        agent: 'Tester',
        message: `[REPAIR_VERIFIED] Workspace verification passed cleanly on cycle ${cycle}.`,
      });
      emit({
        type: 'AGENT_COMPLETE',
        agent: 'Tester',
        message: `Workspace verification passed cleanly on cycle ${cycle}.`,
      });
      return;
    }

    emit({
      type: 'AGENT_LOG',
      agent: 'Tester',
      message: `[REPAIR_RETRY] Workspace verification reported defects on cycle ${cycle}. Initiating surgical repair...`,
    });

    // 2. Normalize failures and capture active workspace revision
    const normalizedFailures = normalizeFailures(testerResult.content || '');
    const beforeVersion = await computeWorkspaceFingerprint(conversationId);
    try {
      const failureBody = normalizedFailures
        .slice(0, 12)
        .map((f) => `- [${f.id}] (${f.affectedFiles.join(', ') || 'workspace'}): ${f.message}`)
        .join('\n');
      writeMemoryRecord({
        conversationId,
        pipelineRunId,
        namespace: 'finding',
        key: 'latest-tester-failure',
        title: `Tester Verification Failures (Cycle ${cycle})`,
        content: failureBody || (testerResult.content || '').slice(0, 1500),
        sourceKind: 'ARTIFACT',
        sourceId: 'latest-tester-failure',
        sourceHash: beforeVersion,
        stageName: 'Tester',
        authorityLevel: 'AUTHORITATIVE_REF',
        tags: ['finding', 'tester', 'verification'],
        actor: 'SYSTEM_SYNC',
      });
    } catch {}

    // Evaluate trajectory (Oscillation -> Diminishing Returns -> Budget Cap)
    const currentFingerprint = computeDiagnosticFingerprint(
      cycle,
      normalizedFailures.map((f) => ({
        file: f.affectedFiles[0] || 'workspace',
        message: f.message,
        code: f.id,
      }))
    );
    const trajectory = analyzeRepairTrajectory(diagnosticHistory, currentFingerprint, maxCycles);
    if (trajectory.shouldHalt) {
      emit({
        type: 'AGENT_FAIL',
        agent: 'Debugger',
        message: `Repair loop halted: ${trajectory.reason}.`,
      });
      throw new Error(`Workspace verification failed after ${cycle} debug repair cycles (${trajectory.reason}).`);
    }
    diagnosticHistory.push(currentFingerprint);

    emit({
      type: 'AGENT_START',
      agent: 'Debugger',
      message: `Launching Debugger repair cycle ${cycle} (${normalizedFailures.length} failure(s) identified)...`,
    });

    // 3. Execute Debugger to diagnose and plan repairs
    const hasJsFailures = normalizedFailures.some((f) =>
      f.affectedFiles.some((file) => file.endsWith('.js') || file.endsWith('.jsx'))
    );
    const jsGuidance = hasJsFailures
      ? [
          `### Language-Specific Rules for JavaScript`,
          `Target files include JavaScript (.js/.jsx). TypeScript checkJs is active. Do NOT prescribe TypeScript type syntax ('as Type' or ': Type') as that causes TS8010 syntax error. Use runtime instanceof guards (e.g. 'if (form instanceof HTMLFormElement)'), document.querySelector('form'), or JSDoc type annotations.`,
        ].join('\n')
      : '';

    const historyBlock = repairHistory.length > 0
      ? [
          `### Previous Repair Attempts (Most Recent First)`,
          ...repairHistory.slice(-5).reverse().map((h) =>
            `- Cycle ${h.cycle} (Version ${h.beforeVersion.slice(0, 8)}...): Targets=[${h.targets.join(', ')}]. Strategy: "${h.strategySummary}". Failures: ${h.failureCount}.`
          ),
          `Notice: If a previous strategy introduced syntax errors (such as TS8010/TS8011 in .js), do NOT prescribe it again. Use runtime instanceof guards or JSDoc.`,
        ].join('\n')
      : '';

    // Snapshot pre-cycle file contents and assemble canonical context for candidate targets
    const preCycleContents = new Map<string, string>();
    let canonicalDebugSourcesBlock = '';
    try {
      const workspaceFileNames = await listVirtualFiles(conversationId);
      const workspaceSet = new Set(
        workspaceFileNames
          .map((p) => normalizeProjectPath(path.posix.normalize(p.replace(/\\/g, '/'))))
          .filter((p) => !isControlPlaneArtifact(p))
      );

      for (const wf of workspaceSet) {
        const content = await readVirtualFile(conversationId, wf);
        if (typeof content === 'string') {
          preCycleContents.set(wf, content);
        }
      }

      const candidateTargets = new Set<string>();
      for (const f of normalizedFailures) {
        for (const af of f.affectedFiles) {
          const clean = normalizeProjectPath(path.posix.normalize(af.replace(/\\/g, '/')));
          if (workspaceSet.has(clean)) {
            candidateTargets.add(clean);
          }
        }
        // Extract exact workspace file paths mentioned in runtime/import failure details
        for (const wf of workspaceSet) {
          if (wf && f.message.includes(wf)) {
            candidateTargets.add(wf);
          }
        }
      }

      // If runtime failure has no file token matched yet and canonical index.html exists in VFS, resolve from index.html
      if (candidateTargets.size === 0 && normalizedFailures.some((f) => f.affectedFiles.includes('runtime')) && workspaceSet.has('index.html')) {
        candidateTargets.add('index.html');
      }

      const seenDebugFiles = new Set<string>();
      const sourceSections: string[] = [];
      const domSnippets: string[] = [];
      const diffSections: string[] = [];

      for (const ct of candidateTargets) {
        const ctx = await resolveCanonicalRepairContext(conversationId, ct, priorDiffsByFile.get(ct));
        if (ctx.domContractSnippet && !domSnippets.includes(ctx.domContractSnippet)) {
          domSnippets.push(ctx.domContractSnippet);
        }
        if (ctx.priorRepairDiff) {
          diffSections.push(ctx.priorRepairDiff);
        }
        for (const inf of ctx.inflowFiles) {
          if (seenDebugFiles.has(inf.path)) continue;
          seenDebugFiles.add(inf.path);
          sourceSections.push(`#### ${inf.path} (${inf.role})\n\`\`\`\n${inf.content}\n\`\`\``);
        }
      }

      canonicalDebugSourcesBlock = [
        domSnippets.length > 0 ? domSnippets.join('\n\n') : '',
        diffSections.length > 0 ? `### Prior Cycle Repair Diffs\n\`\`\`diff\n${diffSections.join('\n\n')}\n\`\`\`` : '',
        sourceSections.length > 0 ? `### Canonical Repair Source Context\n${sourceSections.join('\n\n')}` : '',
      ].filter(Boolean).join('\n\n');
    } catch {}

    const debugContext = [
      `### Active Base Workspace Version`,
      beforeVersion,
      `### Normalized Failures`,
      ...normalizedFailures.map((f) => `- [${f.id}] (${f.affectedFiles.join(', ') || 'workspace'}): ${f.message}`),
      jsGuidance,
      historyBlock,
      canonicalDebugSourcesBlock,
      `### Original Tester Output`,
      testerResult.content || '',
    ].filter(Boolean).join('\n\n');

    // 3. Load and narrow authorized repair mutation paths BEFORE invoking Debugger (pre-authorization boundary)
    let authorized: AuthorizedFileSet;
    try {
      if (params.authorizedFileSet) {
        authorized = params.authorizedFileSet;
      } else if (params.loadAuthorizedFileSetFn) {
        authorized = await params.loadAuthorizedFileSetFn(conversationId, pipelineRunId);
      } else {
        authorized = await loadAuthorizedFileSet(conversationId, pipelineRunId);
      }
    } catch (authErr: any) {
      emit({
        type: 'AGENT_FAIL',
        agent: 'Debugger',
        message: `Failed to load authorized file set: ${authErr?.message || authErr}`,
      });
      throw new Error(
        `Repair coordinator authorization loader failed on cycle ${cycle}: ${authErr?.message || authErr}`
      );
    }

    const coderAuthorizedPool =
      authorized.coderAuthorizedFiles && authorized.coderAuthorizedFiles.length > 0
        ? authorized.coderAuthorizedFiles
        : authorized.authorizedFiles;
    const coderPoolLowerMap = new Map(
      coderAuthorizedPool.map((p) => [normalizeProjectPath(p).toLowerCase(), normalizeProjectPath(p)])
    );
    const affectedAllowedPaths = Array.from(
      new Set(
        normalizedFailures
          .flatMap((f) => f.affectedFiles)
          .map((af) => coderPoolLowerMap.get(normalizeProjectPath(af).toLowerCase()))
          .filter((p): p is string => Boolean(p))
      )
    );
    const preAuthorizedDebugPaths =
      affectedAllowedPaths.length > 0 ? affectedAllowedPaths : coderAuthorizedPool;

    const debugResult = await executeStageFn('Debugger', debugContext, undefined, {
      allowedMutationPaths: preAuthorizedDebugPaths,
    });
    const debugAccepted =
      debugResult &&
      (debugResult.status === 'ACCEPTED' || debugResult.stageExecution?.state === 'ACCEPTED');

    if (!debugAccepted) {
      throw new Error(`Debugger repair planning failed on cycle ${cycle}.`);
    }

    // 5. Extract canonical repair plan from Debugger output and validate against active revision & authorized files
    const plan = extractRepairPlanFromDebuggerOutput(
      debugResult.content || '',
      beforeVersion,
      normalizedFailures,
      authorized
    );

    const planValidation = validateRepairPlan({
      plan,
      failures: normalizedFailures,
      baseWorkspaceVersion: beforeVersion,
      authorized,
    });

    if (!planValidation.valid) {
      const issueSummary = planValidation.issues.map((i) => `[${i.code}] ${i.message}`).join('; ');
      emit({
        type: 'AGENT_FAIL',
        agent: 'Debugger',
        message: `Canonical repair plan failed validation: ${issueSummary || 'Invalid repair plan'}`,
      });
      throw new Error(
        `Repair plan validation failed on cycle ${cycle}: ${issueSummary || 'Plan did not meet validation criteria'}`
      );
    }

    const authorizedTargets = planValidation.authorizedTargets;
    if (!authorizedTargets || authorizedTargets.length === 0) {
      emit({
        type: 'AGENT_FAIL',
        agent: 'Debugger',
        message: 'Canonical repair plan validated but resolved 0 authorized repair targets.',
      });
      throw new Error(
        `Repair plan validation failed on cycle ${cycle}: Resolved 0 authorized repair targets.`
      );
    }

    emit({
      type: 'AGENT_LOG',
      agent: 'Debugger',
      message: `[REPAIR_PLAN_VALIDATED] Repair plan validated for ${authorizedTargets.length} file(s) on revision ${beforeVersion.slice(0, 8)}.`,
    });

    const strategySummary = (plan.instructions || [])
      .map((l: string) => l.trim().replace(/^[-*#\d.]+\s*/, ''))
      .filter((l: string) => l.length > 0)
      .slice(0, 2)
      .join('; ')
      .slice(0, 150) || 'Targeted surgical repair';

    repairHistory.push({
      cycle,
      beforeVersion,
      targets: authorizedTargets,
      strategySummary,
      failureCount: normalizedFailures.length,
    });

    // 6. Check whether Debugger already applied direct surgical patches via tools, and invoke Coder only for remaining unpatched targets
    const targetsNeedingCoder: string[] = [];
    for (const targetFile of authorizedTargets) {
      const normTarget = normalizeProjectPath(path.posix.normalize(targetFile.replace(/\\/g, '/')));
      const preContent = preCycleContents.get(normTarget);
      let patchedByDebugger = false;
      if (typeof preContent === 'string') {
        try {
          const postDebugContent = await readVirtualFile(conversationId, normTarget);
          if (typeof postDebugContent === 'string' && postDebugContent !== preContent && postDebugContent.trim().length > 0) {
            patchedByDebugger = true;
            priorDiffsByFile.set(
              normTarget,
              buildCompactLineDiff(normTarget, preContent, postDebugContent)
            );
            emit({
              type: 'AGENT_LOG',
              agent: 'Debugger',
              message: `[REPAIR_DIRECT_APPLIED] Debugger patched "${normTarget}" directly via tools; skipping redundant Coder rewrite.`,
            });
          }
        } catch {}
      }
      if (!patchedByDebugger) {
        targetsNeedingCoder.push(targetFile);
      }
    }

    // Route unpatched targets to Coder with canonical inflow context, DOM contracts, and prior-cycle diffs
    if (targetsNeedingCoder.length > 0) {
      emit({
        type: 'AGENT_START',
        agent: 'Coder',
        message: `Invoking Coder to implement targeted repairs across ${targetsNeedingCoder.length} authorized file(s)...`,
      });

      const coderRepairInstructions = [
        `### Targeted Repair Plan`,
        `Base Workspace Version: ${beforeVersion}`,
        plan.instructions.length ? `Patches & Fix Instructions from Debugger:\n${plan.instructions.join('\n')}` : '',
        `Issues To Resolve:`,
        ...normalizedFailures.map((f) => `- ${f.id}: ${f.message}`),
      ].filter(Boolean).join('\n\n');

      for (const targetFile of targetsNeedingCoder) {
        try {
          const normTarget = normalizeProjectPath(path.posix.normalize(targetFile.replace(/\\/g, '/')));
          let fileRepairInstructions = coderRepairInstructions;
          let preRepairContent = preCycleContents.get(normTarget);
          try {
            if (preRepairContent === undefined) {
              preRepairContent = (await readVirtualFile(conversationId, normTarget)) ?? undefined;
            }
            const priorDiff = priorDiffsByFile.get(normTarget);
            const repairContext = await resolveCanonicalRepairContext(conversationId, normTarget, priorDiff);
            if (repairContext.domContractSnippet) {
              fileRepairInstructions += `\n\n${repairContext.domContractSnippet}`;
            }
            if (repairContext.priorRepairDiff) {
              fileRepairInstructions += `\n\n### Prior Repair Diff (Previous Cycle Attempt on ${normTarget}):\n\`\`\`diff\n${repairContext.priorRepairDiff}\n\`\`\`\nAvoid repeating an ineffective edit; fix the underlying root cause cleanly.`;
            }
            if (repairContext.inflowFiles.length > 0) {
              fileRepairInstructions +=
                `\n\n### Linked Context Files:\n` +
                repairContext.inflowFiles
                  .map((f) => `#### ${f.path} (${f.role})\n\`\`\`\n${f.content}\n\`\`\``)
                  .join('\n\n');
            }
          } catch {}

          if (targetFile.endsWith('.js') || targetFile.endsWith('.jsx')) {
            fileRepairInstructions += `\n\nIMPORTANT LANGUAGE RULE FOR JAVASCRIPT (.js):\nOutput pure standard ECMAScript only. DO NOT use TypeScript 'as Type' type assertions or ': Type' annotations (they trigger TS8010 syntax error). For DOM properties (.value, .reset, .dataset), use runtime guards (e.g., if (el instanceof HTMLInputElement)), querySelector, or JSDoc.`;
          }
          await executeStageFn('Coder', fileRepairInstructions, targetFile);

          // Record compact diff so subsequent cycles know what was changed
          try {
            const afterRepairContent = await readVirtualFile(conversationId, normTarget);
            if (preRepairContent !== undefined && typeof afterRepairContent === 'string') {
              priorDiffsByFile.set(
                normTarget,
                buildCompactLineDiff(normTarget, preRepairContent, afterRepairContent)
              );
            }
          } catch {}
        } catch (err: any) {
          if (err?.message?.includes('Unexpected stage Coder')) {
            break;
          }
          throw err;
        }
      }
    }

    emit({
      type: 'AGENT_LOG',
      agent: targetsNeedingCoder.length > 0 ? 'Coder' : 'Debugger',
      message: `[REPAIR_COMMITTED] Applied and committed targeted repairs across ${authorizedTargets.join(', ')}.`,
    });

    emit({
      type: 'AGENT_COMPLETE',
      agent: 'Debugger',
      message: `Debugger repair cycle ${cycle} completed. Re-running Tester verification...`,
    });
  }
}

/**
 * Convenience wrapper around `coordinateRepair` that unpacks optional overrides
 * for authorized files, custom authorization loader, cycle budget, and persisted verification.
 */
export async function verifyAndRepairWorkspace(
  conversationId: string,
  pipelineRunId: string,
  executeStageFn: (
    stageName: string,
    customInput?: string,
    targetFile?: string,
    runtimeOverrides?: { allowedMutationPaths?: string[] }
  ) => Promise<any>,
  emit: (evt: any) => void,
  options?: {
    authorizedFileSet?: any;
    loadAuthorizedFileSetFn?: (conversationId: string, pipelineRunId: string) => Promise<any>;
    maxCycles?: number;
    requirePersistedVerification?: boolean;
  }
): Promise<void> {
  return coordinateRepair({
    conversationId,
    pipelineRunId,
    executeStageFn,
    emit,
    maxCycles: options?.maxCycles ?? 10,
    authorizedFileSet: options?.authorizedFileSet,
    loadAuthorizedFileSetFn: options?.loadAuthorizedFileSetFn,
    requirePersistedVerification: options?.requirePersistedVerification,
  });
}
