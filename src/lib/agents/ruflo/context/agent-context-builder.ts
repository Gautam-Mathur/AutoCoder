import {
  findActiveOrLatestMeetingRoom,
  findLatestDeliberationState,
  findMeetingDecisionsByStatuses,
  findRecentMeetingMessages,
  findRequirementTraceItems,
} from '../meeting-room/room-repo';
import { findAcceptedArtifactSummaries } from '../pipeline-state-repo';
import { AGENT_DEFS } from '../agents';
import { getStageContract } from '../contracts/registry';
import { createContentHash } from '../contracts/fingerprints';
import { getPrecompiledSystemPrompt } from './prompt-prefix-cache';
import { getPerformanceConfig } from '../runtime/perf-config';
import { markTraceTimestamp, recordTraceMetrics } from '../runtime/telemetry';
import { readVirtualFilesBatch, onVfsFileMutated } from '../vfs';
import { extractMdSection } from '../markdown-utils';
import { SECURITY_BOUNDARY_NOTICE } from '../meeting-room/config';
import {
  getOrRebuildAgentContinuity,
  invalidateContinuityBySource,
  type InteractionMode,
} from '../continuity/agent-continuity';
import {
  loadProjectMemoryIndex,
  retrieveRelevantSsdMemoryBlock,
} from '../memory-storage';
import {
  computeDeterministicContextCacheKey,
  CONTEXT_BUILDER_VERSION,
  getCachedContextPack,
  getCachedRetrieval,
  invalidateContextLayers,
  RETRIEVAL_ALGORITHM_VERSION,
  setCachedContextPack,
  setCachedRetrieval,
} from './context-cache';
import {
  estimateTokensForModel,
  packPriorityContextSections,
  type PriorityContextSection,
  TOKEN_ESTIMATOR_VERSION,
} from './context-token-budget';
import {
  evaluateContextIntegrity,
  type ContextIntegrityReport,
} from './context-integrity-gate';
import { formatProvenanceTag } from './prompting/composer';

export interface BuildAgentContextInput {
  conversationId: string;
  pipelineRunId: string;
  agentName: string;
  mode: InteractionMode;
  stageName?: string;
  threadId?: string;
  assignment: string;
  maxInputTokens: number;
  maxOutputTokens?: number;
  targetFile?: string;
  referencedFiles?: string[];
  toolResultVersion?: string;
  scopeHash?: string;
  modelTag?: string;
  correlationId?: string;
  customDirectives?: string;
  optionalInputAssumptions?: string[];
  bypassCache?: boolean;
}

import type { ContextSourceRef } from './context-types';
export type { ContextSourceRef };

export interface BuiltAgentContext {
  systemContext: string;
  userContext: string;
  sourceRefs: ContextSourceRef[];
  contextHash: string;
  estimatedInputTokens: number;
  cacheHit: boolean;
  retrievalCacheHit: boolean;
  integrityReport: ContextIntegrityReport;
  mode: InteractionMode;
}

const globalHookRegistered = global as unknown as { __autocoderContextVfsHook?: boolean };
if (!globalHookRegistered.__autocoderContextVfsHook) {
  globalHookRegistered.__autocoderContextVfsHook = true;
  onVfsFileMutated((conversationId, filePath) => {
    invalidateContextLayers({ conversationId, changedVfsPath: filePath });
    invalidateContinuityBySource({ conversationId, sourceFilePath: filePath });
  });
}

function extractDecisionReferencedHashes(decision: {
  relatedArtifact?: string | null;
  associatedFiles?: string;
  supportingEvidence?: string;
  revisionHistoryJson?: string;
}): Record<string, string> {
  const refs: Record<string, string> = {};

  if (decision.revisionHistoryJson) {
    try {
      const parsed = JSON.parse(decision.revisionHistoryJson);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (entry && typeof entry === 'object' && entry.referencedHashes && typeof entry.referencedHashes === 'object') {
            for (const [k, v] of Object.entries(entry.referencedHashes as Record<string, unknown>)) {
              if (typeof v === 'string' && v.trim()) {
                refs[k.trim()] = v.trim();
              }
            }
          }
        }
      }
    } catch {}
  }

  if (decision.associatedFiles) {
    try {
      const files = JSON.parse(decision.associatedFiles);
      if (Array.isArray(files)) {
        for (const item of files) {
          if (item && typeof item === 'object' && typeof item.path === 'string' && typeof item.hash === 'string') {
            refs[item.path.trim()] = item.hash.trim();
          } else if (typeof item === 'string') {
            const m = item.match(/^(.+?)#hash:([a-f0-9]{6,64})$/i);
            if (m) refs[m[1].trim()] = m[2].trim();
          }
        }
      }
    } catch {}
  }

  if (decision.supportingEvidence) {
    const pairRegex = /\[hash:([^\s=\]]+)=([a-f0-9]{6,64})\]/gi;
    for (const m of decision.supportingEvidence.matchAll(pairRegex)) {
      refs[m[1].trim()] = m[2].trim();
    }
    if (decision.relatedArtifact && Object.keys(refs).length === 0) {
      const singleHash = decision.supportingEvidence.match(/\[hash:([a-f0-9]{6,64})\]/i);
      if (singleHash) {
        refs[decision.relatedArtifact.trim()] = singleHash[1].trim();
      }
    }
  }

  return refs;
}

function verifyDecisionHashFreshness(
  decision: {
    id: string;
    title: string;
    relatedArtifact?: string | null;
    associatedFiles?: string;
    supportingEvidence?: string;
    revisionHistoryJson?: string;
  },
  liveArtifactHashes: Record<string, string>,
  acceptedArtifacts: Array<{ filePath: string; contentHash?: string | null }>
): { fresh: boolean; staleReason?: string } {
  const referencedHashes = extractDecisionReferencedHashes(decision);
  for (const [filePath, expectedHash] of Object.entries(referencedHashes)) {
    const acceptedMatch = acceptedArtifacts.find((a) => a.filePath === filePath);
    const liveHash = liveArtifactHashes[filePath] || acceptedMatch?.contentHash || undefined;
    if (!liveHash) {
      return {
        fresh: false,
        staleReason: `Referenced file "${filePath}" missing from live VFS`,
      };
    }
    const expLower = expectedHash.toLowerCase();
    const liveLower = liveHash.toLowerCase();
    const matches =
      liveLower === expLower ||
      (expLower.length >= 6 && liveLower.startsWith(expLower)) ||
      (liveLower.length >= 6 && expLower.startsWith(liveLower));
    if (!matches) {
      return {
        fresh: false,
        staleReason: `Hash mismatch for "${filePath}" (expected ${expLower.slice(0, 8)}, live ${liveLower.slice(0, 8)})`,
      };
    }
  }
  return { fresh: true };
}

function selectRoleFilteredExcerpt(params: {
  agentName: string;
  artifactName: string;
  content: string;
  targetFile?: string;
}): string {
  const { agentName, artifactName, content, targetFile } = params;
  const trimmed = content.trim();
  if (trimmed.length <= 3200) return trimmed;

  // Never strip exact implementation code for Coder / Debugger
  if (
    (agentName === 'Coder' || agentName === 'Debugger') &&
    artifactName === targetFile
  ) {
    return trimmed;
  }

  if (agentName === 'System' && artifactName === 'architecture.md') {
    const picked = [
      extractMdSection(trimmed, 'Tech Stack'),
      extractMdSection(trimmed, 'Project Files') || extractMdSection(trimmed, 'Project Folder Structure'),
      extractMdSection(trimmed, 'Modules'),
    ].filter(Boolean);
    if (picked.length > 0) return picked.join('\n\n');
  }

  if (agentName === 'Security' && artifactName === 'backend_spec.md') {
    const picked = [
      extractMdSection(trimmed, 'API Endpoints'),
      extractMdSection(trimmed, 'Middleware'),
    ].filter(Boolean);
    if (picked.length > 0) return picked.join('\n\n');
  }

  return trimmed;
}

/**
 * Section 7: Shared Agent Context Builder supporting BOTH projections:
 * - EXECUTION: Authoritative requirements, stage contract, accepted upstream artifacts, COMMITTED decisions only, VFS files, compact continuity.
 * - COLLABORATION: Discussion objective, role mandate, thread messages, evidence, clear PROPOSED vs ACCEPTED vs COMMITTED authority labels.
 */
export async function buildAgentContext(
  input: BuildAgentContextInput
): Promise<BuiltAgentContext> {
  const {
    conversationId,
    pipelineRunId,
    agentName,
    mode,
    stageName = agentName,
    threadId,
    assignment,
    maxInputTokens,
    targetFile,
    referencedFiles = [],
    toolResultVersion = 'v1',
    scopeHash = 'default-scope',
    modelTag,
    correlationId,
    customDirectives,
    bypassCache = false,
  } = input;

  const def = AGENT_DEFS[agentName];
  if (!def) {
    throw new Error(`Context Builder Error: Unknown agent "${agentName}".`);
  }

  const cfg = getPerformanceConfig();
  markTraceTimestamp(correlationId, 'contextRetrievalStartAt');

  const systemContext = getPrecompiledSystemPrompt({
    agentName,
    mode,
    basePrompt: def.systemPrompt,
    constraintsBlock:
      mode === 'COLLABORATION'
        ? `${SECURITY_BOUNDARY_NOTICE}\nPreserve authoritative contracts & evidence citations.`
        : 'Output strictly matches required stage contract schema.',
    toolsSignature: def.tools.join(','),
  });

  // 1. Determine candidate paths & load authoritative state in bounded parallel batch
  let requiredArtifactNames: string[] = [];
  if (mode === 'EXECUTION') {
    try {
      requiredArtifactNames = getStageContract(stageName).inputArtifacts.map((i) => i.name);
    } catch {
      requiredArtifactNames = [];
    }
  }

  const candidateFilePaths = Array.from(
    new Set([
      ...requiredArtifactNames,
      ...(targetFile ? [targetFile] : []),
      ...referencedFiles.slice(0, 4),
    ])
  );

  const [vfsContents, requirements, room, acceptedArtifacts, continuity, ssdMemory, concludedDeliberation] = await Promise.all([
    readVirtualFilesBatch(conversationId, candidateFilePaths),
    findRequirementTraceItems(conversationId).catch(() => []),
    findActiveOrLatestMeetingRoom(conversationId).catch(() => null),
    findAcceptedArtifactSummaries(conversationId, pipelineRunId).catch(() => []),
    getOrRebuildAgentContinuity({
      conversationId,
      pipelineRunId,
      agentName,
      mode,
      stageName,
      assignment,
      threadId,
    }),
    retrieveRelevantSsdMemoryBlock({
      conversationId,
      pipelineRunId,
      agentName,
      assignment,
      targetFile,
      limit: 5,
    }).catch(() => ({ block: '', matchedKeys: [] })),
    mode === 'EXECUTION'
      ? findLatestDeliberationState(conversationId, 'CONCLUDED').catch(() => null)
      : Promise.resolve(null),
  ]);

  const [decisions, threadMessages] = room
    ? await Promise.all([
        findMeetingDecisionsByStatuses(
          room.id,
          mode === 'EXECUTION'
            ? ['COMMITTED']
            : ['PROPOSED', 'UNDER_DISCUSSION', 'ACCEPTED', 'COMMITTED'],
          10
        ).catch(() => []),
        mode === 'COLLABORATION'
          ? findRecentMeetingMessages(room.id, threadId, 12).catch(() => [])
          : Promise.resolve([]),
      ])
    : [[], []];

  markTraceTimestamp(correlationId, 'contextRetrievalEndAt');

  const liveArtifactHashes: Record<string, string> = {};
  for (const fp of candidateFilePaths) {
    const raw = vfsContents.get(fp);
    if (raw !== undefined) {
      liveArtifactHashes[fp] = createContentHash(raw);
    }
  }

  // Load any extra file paths referenced by COMMITTED decisions' hash bindings so freshness check is complete
  const committedRaw = decisions.filter((d) => d.status === 'COMMITTED');
  const extraDecisionRefPaths = Array.from(
    new Set(
      committedRaw
        .flatMap((d) => Object.keys(extractDecisionReferencedHashes(d as any)))
        .filter((fp) => !(fp in liveArtifactHashes))
    )
  );
  if (extraDecisionRefPaths.length > 0) {
    const extraVfs = await readVirtualFilesBatch(conversationId, extraDecisionRefPaths).catch(
      () => new Map<string, string>()
    );
    for (const [fp, content] of extraVfs.entries()) {
      if (content !== undefined) {
        liveArtifactHashes[fp] = createContentHash(content);
      }
    }
  }

  const freshCommittedDecisions: typeof committedRaw = [];
  const staleCommittedDecisions: Array<{ decision: (typeof committedRaw)[number]; staleReason: string }> = [];
  for (const d of committedRaw) {
    const freshness = verifyDecisionHashFreshness(d as any, liveArtifactHashes, acceptedArtifacts);
    if (freshness.fresh) {
      freshCommittedDecisions.push(d);
    } else {
      staleCommittedDecisions.push({
        decision: d,
        staleReason: freshness.staleReason || 'Referenced artifact hash drifted',
      });
    }
  }
  const staleDecisionIds = new Set(staleCommittedDecisions.map((s) => s.decision.id));

  const workspaceSnapshotHash = createContentHash(
    Object.keys(liveArtifactHashes)
      .sort()
      .map((k) => `${k}:${liveArtifactHashes[k]}`)
      .join('|')
  );
  const concludedDeliberationVersion = concludedDeliberation
    ? `;cdc:${concludedDeliberation.id}:${concludedDeliberation.updatedAt.getTime()}`
    : '';
  const decisionStateVersion =
    decisions
      .map(
        (d) =>
          `${d.id}:${d.status}:v${(d as { version?: number }).version || 1}:${staleDecisionIds.has(d.id) ? 'STALE' : 'FRESH'}`
      )
      .join(',') + concludedDeliberationVersion;
  const threadVersion =
    mode === 'COLLABORATION'
      ? threadMessages.map((m) => `${m.id}:${m.createdAt.getTime()}`).join(',')
      : 'exec-no-thread';

  const systemPromptVersion = createContentHash(systemContext).slice(0, 12);
  const ssdManifestDigest = (() => {
    try {
      return loadProjectMemoryIndex(conversationId).manifest.digest.slice(0, 12);
    } catch {
      return 'none';
    }
  })();
  const cacheKey = computeDeterministicContextCacheKey({
    conversationId,
    pipelineRunId,
    agentName,
    mode,
    stageName,
    threadId,
    assignmentHash: createContentHash(assignment).slice(0, 12),
    workspaceSnapshotHash,
    contractFingerprint: `${stageName}:${requiredArtifactNames.join(',')}`,
    decisionStateVersion: decisionStateVersion || 'none',
    artifactHashes: liveArtifactHashes,
    threadVersion: threadVersion || 'none',
    systemPromptVersion,
    agentConfigVersion: `${def.temperature}:${def.modelTier || 'none'}`,
    retrievalVersion: RETRIEVAL_ALGORITHM_VERSION,
    compilerVersion: CONTEXT_BUILDER_VERSION,
    tokenizerVersion: TOKEN_ESTIMATOR_VERSION,
    maxInputTokens,
    scopeHash,
    toolResultVersion: `${toolResultVersion}:${ssdManifestDigest}`,
  });

  // Layer A (Retrieval Cache) check
  let retrievalCacheHit = false;
  const retrievalEntry = !bypassCache ? getCachedRetrieval(cacheKey) : null;
  if (retrievalEntry) {
    retrievalCacheHit = true;
  }

  // Layer B (Pack Cache) check
  const packEntry = !bypassCache
    ? getCachedContextPack(cacheKey, conversationId, scopeHash)
    : null;

  const mandatoryReqs = requirements.filter(
    (r) =>
      ['EXPLICIT', 'EXPLICIT_USER', 'DERIVED', 'NECESSARY_TECHNICAL'].includes(
        String(r.category).toUpperCase()
      ) || r.priority === 'CRITICAL'
  );
  const committedDecisions = freshCommittedDecisions;

  if (packEntry) {
    markTraceTimestamp(correlationId, 'contextValidationStartAt');
    const gate = evaluateContextIntegrity({
      conversationId,
      pipelineRunId,
      agentName,
      mode,
      stageName,
      assignment,
      systemContext: packEntry.systemContext,
      userContext: packEntry.userContext,
      sourceRefs: packEntry.sourceRefs,
      estimatedInputTokens: packEntry.estimatedInputTokens,
      maxInputTokens,
      mandatoryReqCodes: mandatoryReqs.map((r) => r.reqCode),
      requiredArtifactNames,
      expectedArtifactHashes: liveArtifactHashes,
      committedDecisionTitles: committedDecisions.map((d) => d.title),
      cacheHit: true,
      expectedScopeHash: scopeHash,
      actualScopeHash: packEntry.scopeHash,
    });
    markTraceTimestamp(correlationId, 'contextValidationEndAt');

    if (gate.status === 'PASS' || gate.status === 'PASS_WITH_WARNINGS') {
      markTraceTimestamp(correlationId, 'contextCompilationEndAt');
      recordTraceMetrics(correlationId, {
        contextHash: packEntry.contextHash,
        contextCacheHit: true,
        retrievalCacheHit: true,
        estimatedInputTokens: packEntry.estimatedInputTokens,
      });
      return {
        systemContext: packEntry.systemContext,
        userContext: packEntry.userContext,
        sourceRefs: packEntry.sourceRefs,
        contextHash: packEntry.contextHash,
        estimatedInputTokens: packEntry.estimatedInputTokens,
        cacheHit: true,
        retrievalCacheHit: true,
        integrityReport: gate,
        mode,
      };
    }
  }

  // Rebuild / Assemble freshly with Source-Aware Deduplication & P0–P7 Budget Packing
  const sourceRefs: ContextSourceRef[] = [];
  const seenSourceKeys = new Set<string>();
  const addRef = (ref: ContextSourceRef) => {
    const k = `${ref.kind}:${ref.id}:${ref.version || ''}:${ref.contentHash || ''}`;
    if (seenSourceKeys.has(k)) return false;
    seenSourceKeys.add(k);
    sourceRefs.push(ref);
    return true;
  };

  if (mode === 'EXECUTION' && stageName) {
    addRef({ kind: 'CONTRACT', id: stageName });
  }

  // Record Layer A Retrieval Cache
  const dependsOnPaths = new Set(candidateFilePaths.map((p) => p.toLowerCase()));
  setCachedRetrieval(
    {
      key: cacheKey,
      conversationId,
      pipelineRunId,
      scopeHash,
      threadId,
      sourceRefs: [...sourceRefs],
      artifactContents: Object.fromEntries(vfsContents.entries()),
      dependsOnPaths,
      createdAt: Date.now(),
      ttlMs: cfg.cacheTtlMs,
    },
    cfg.cacheMaxEntries
  );

  const prioritySections: PriorityContextSection[] = [];

  // P0: Trusted system / security boundary
  prioritySections.push({
    id: 'p0-security',
    priority: 'P0',
    label: 'Security Policy Boundary',
    content: SECURITY_BOUNDARY_NOTICE,
    mandatory: true,
  });

  // P1: Assignment & Stage Contract
  prioritySections.push({
    id: 'p1-assignment',
    priority: 'P1',
    label: 'Current Task Assignment',
    content: `=== ASSIGNMENT (${mode} | ${agentName}) ===\nStage: ${stageName}${targetFile ? ` | Target: ${targetFile}` : ''}\n${assignment}`,
    mandatory: true,
  });

  // P2: Mandatory Requirements & COMMITTED Decisions ONLY as binding instructions
  const p2Lines: string[] = [];
  if (mandatoryReqs.length > 0) {
    const reqTag = formatProvenanceTag('USER_REQUIREMENT');
    p2Lines.push(
      `=== MANDATORY REQUIREMENTS ===\n` +
        mandatoryReqs
          .map((r) => `- ${reqTag} [${r.reqCode} v${(r as { version?: number }).version || 1} | ${r.category}] ${r.originalRequirement}`)
          .join('\n')
    );
  }
  if (committedDecisions.length > 0) {
    const decTag = formatProvenanceTag('COMMITTED_DECISION');
    for (const d of committedDecisions) {
      addRef({ kind: 'DECISION', id: d.id, version: (d as { version?: number }).version || 1 });
    }
    p2Lines.push(
      `=== COMMITTED DECISIONS (BINDING EXECUTION AUTHORITY) ===\n` +
        committedDecisions.map((d) => `- ${decTag} [COMMITTED] ${d.title}: ${d.decision}`).join('\n')
    );
  }
  if (mode === 'EXECUTION' && concludedDeliberation?.finalOutcomeJson) {
    try {
      const outcome = JSON.parse(concludedDeliberation.finalOutcomeJson);
      if (outcome && typeof outcome.decision === 'string' && outcome.decision.trim()) {
        addRef({ kind: 'DECISION', id: `cdc-${concludedDeliberation.id}` });
        p2Lines.push(
          `=== CONCLUDED DELIBERATION CONSENSUS (BINDING EXECUTION AUTHORITY) ===\n` +
            `- ${formatProvenanceTag('COMMITTED_DECISION')} [CONCLUDED] ${outcome.decision.trim()}`
        );
      }
    } catch {
      // Ignore malformed deliberation JSON
    }
  }
  if (p2Lines.length > 0) {
    prioritySections.push({
      id: 'p2-mandatory-authority',
      priority: 'P2',
      label: 'Mandatory Requirements & Committed Decisions',
      content: p2Lines.join('\n\n'),
      mandatory: true,
    });
  }

  // P3: Upstream Accepted Artifacts (deduplicated by exact file/hash)
  const evidenceTag = formatProvenanceTag('WORKSPACE_EVIDENCE');
  const artifactBlocks: string[] = [];
  for (const fp of requiredArtifactNames) {
    const raw = vfsContents.get(fp);
    if (!raw || !raw.trim()) continue;
    const artMeta = acceptedArtifacts.find((a) => a.filePath === fp);
    const hash = liveArtifactHashes[fp] || createContentHash(raw);
    if (!addRef({ kind: 'ARTIFACT', id: fp, version: artMeta?.version || 1, contentHash: hash })) {
      continue;
    }
    const filtered = selectRoleFilteredExcerpt({ agentName, artifactName: fp, content: raw, targetFile });
    artifactBlocks.push(
      `=== ARTIFACT: ${fp} ===\n${evidenceTag} [Source Hash: ${hash.slice(0, 8)}]\n${filtered}\n=== END ARTIFACT: ${fp} ===`
    );
  }
  if (artifactBlocks.length > 0) {
    prioritySections.push({
      id: 'p3-upstream-artifacts',
      priority: 'P3',
      label: 'Accepted Upstream Artifacts',
      content: artifactBlocks.join('\n\n'),
    });
  }

  // P4: Relevant VFS file excerpts (target / referenced code preserved verbatim)
  const vfsBlocks: string[] = [];
  for (const fp of candidateFilePaths) {
    if (requiredArtifactNames.includes(fp)) continue;
    const raw = vfsContents.get(fp);
    if (!raw || !raw.trim()) continue;
    const hash = liveArtifactHashes[fp] || createContentHash(raw);
    if (!addRef({ kind: 'VFS_FILE', id: fp, contentHash: hash })) continue;
    vfsBlocks.push(`--- VFS FILE: ${fp} ${evidenceTag} (hash:${hash.slice(0, 8)}) ---\n${raw}`);
  }
  if (vfsBlocks.length > 0) {
    prioritySections.push({
      id: 'p4-vfs-files',
      priority: 'P4',
      label: 'Relevant Workspace VFS Files',
      content: vfsBlocks.join('\n\n'),
      exactCodePreserve: true,
    });
  }

  // P5: Shared Compact Continuity Index + Selective SSD Memory + Typed Optional-Input Assumptions
  const p5Parts: string[] = [];
  if (continuity.establishedFacts.length > 0 || continuity.unresolvedQuestionIds.length > 0) {
    p5Parts.push(
      `=== CONTINUITY SUMMARY (v${continuity.version} | prevMode=${continuity.lastInteractionMode}) ===\n` +
        continuity.establishedFacts
          .slice(0, 8)
          .map((f) => `- ${evidenceTag} ${f.statement}`)
          .join('\n') +
        (continuity.unresolvedQuestionIds.length > 0
          ? `\n- ${formatProvenanceTag('UNRESOLVED_DISCUSSION')} Unresolved Issues (DO NOT ASSUME AS REQUIREMENT): ${continuity.unresolvedQuestionIds.join(', ')}`
          : '')
    );
  }
  const autoOptionalAssumptions: string[] = [...(input.optionalInputAssumptions || [])];
  if (mode === 'EXECUTION') {
    try {
      const stageContract = getStageContract(stageName);
      for (const req of stageContract.inputArtifacts) {
        if (
          (req.missingBehaviour === 'WARN' || req.missingBehaviour === 'USE_FALLBACK') &&
          !vfsContents.get(req.name)?.trim()
        ) {
          autoOptionalAssumptions.push(
            `Optional artifact '${req.name}' (${req.contract}) not present; use architecture/workspace evidence instead of fabricating an unnecessary layer.`
          );
        }
      }
    } catch {
      // Non-pipeline agent
    }
  }
  if (autoOptionalAssumptions.length > 0) {
    const assumptionTag = formatProvenanceTag('AGENT_ASSUMPTION');
    p5Parts.push(
      `=== OMITTED OPTIONAL INPUT ASSUMPTIONS ===\n` +
        Array.from(new Set(autoOptionalAssumptions))
          .map((a) => (a.includes('[AGENT_ASSUMPTION') ? `- ${a}` : `- ${assumptionTag} ${a}`))
          .join('\n')
    );
  }
  if (staleCommittedDecisions.length > 0) {
    const unresolvedTag = formatProvenanceTag('UNRESOLVED_DISCUSSION');
    p5Parts.push(
      `=== STALE MEETING DECISIONS (DOWNGRADED TO UNRESOLVED) ===\n` +
        staleCommittedDecisions
          .map(
            ({ decision, staleReason }) =>
              `- ${unresolvedTag} [UNRESOLVED — DO NOT ASSUME] ${decision.title}: ${decision.decision} (${staleReason})`
          )
          .join('\n')
    );
  }
  if (ssdMemory.block) {
    p5Parts.push(ssdMemory.block);
  }
  if (p5Parts.length > 0) {
    prioritySections.push({
      id: 'p5-continuity',
      priority: 'P5',
      label: 'Shared Continuity & Persistent Memory',
      content: p5Parts.join('\n\n'),
    });
  }

  // P6: Collaboration projection context (explicit authority labels on non-committed proposals + relevant thread msgs)
  if (mode === 'COLLABORATION') {
    const collabParts: string[] = [];
    const unresolvedTag = formatProvenanceTag('UNRESOLVED_DISCUSSION');
    const nonCommitted = decisions.filter((d) => d.status !== 'COMMITTED');
    if (nonCommitted.length > 0) {
      collabParts.push(
        `=== DISCUSSION DECISIONS (NON-BINDING UNLESS COMMITTED) ===\n` +
          nonCommitted.map((d) => `- ${unresolvedTag} [${d.status}] ${d.title}: ${d.decision}`).join('\n')
      );
    }
    if (threadMessages.length > 0) {
      for (const m of threadMessages) {
        addRef({ kind: 'MEETING_MESSAGE', id: m.id });
      }
      collabParts.push(
        `=== THREAD DISCUSSION MESSAGES ===\n` +
          threadMessages
            .reverse()
            .map((m) => `- ${unresolvedTag} [${m.authorName} | ${m.messageType}]: ${m.content.slice(0, 400)}`)
            .join('\n')
      );
    }
    if (collabParts.length > 0) {
      prioritySections.push({
        id: 'p6-collaboration',
        priority: 'P6',
        label: 'Relevant Thread & Authority Labels',
        content: collabParts.join('\n\n'),
      });
    }
  }

  // P7: Custom directives / background
  if (customDirectives && customDirectives.trim()) {
    prioritySections.push({
      id: 'p7-directives',
      priority: 'P7',
      label: 'Additional Directives',
      content: customDirectives.trim(),
    });
  }

  const systemTokens = estimateTokensForModel(systemContext, modelTag);
  const availableUserTokens = Math.max(256, maxInputTokens - systemTokens);
  const packed = packPriorityContextSections({
    sections: prioritySections,
    maxInputTokens: availableUserTokens,
    modelTag,
  });

  const userContext = packed.includedSections.map((s) => s.content).join('\n\n');
  const estimatedInputTokens = systemTokens + packed.estimatedInputTokens;
  const contextHash = createContentHash(`${systemContext}\n${userContext}`);

  markTraceTimestamp(correlationId, 'contextValidationStartAt');
  const integrityReport = evaluateContextIntegrity({
    conversationId,
    pipelineRunId,
    agentName,
    mode,
    stageName,
    assignment,
    systemContext,
    userContext,
    sourceRefs,
    estimatedInputTokens,
    maxInputTokens,
    mandatoryReqCodes: mandatoryReqs.map((r) => r.reqCode),
    requiredArtifactNames,
    expectedArtifactHashes: liveArtifactHashes,
    committedDecisionTitles: committedDecisions.map((d) => d.title),
    cacheHit: false,
    expectedScopeHash: scopeHash,
    actualScopeHash: scopeHash,
  });
  markTraceTimestamp(correlationId, 'contextValidationEndAt');

  if (integrityReport.status === 'BLOCKED') {
    throw new Error(`Context Integrity Gate BLOCKED inference: ${integrityReport.blockers.join('; ')}`);
  }

  setCachedContextPack(
    {
      key: cacheKey,
      conversationId,
      pipelineRunId,
      mode,
      threadId,
      scopeHash,
      systemContext,
      userContext,
      sourceRefs,
      contextHash,
      estimatedInputTokens,
      dependsOnPaths,
      decisionStateVersion: decisionStateVersion || 'none',
      threadVersion: threadVersion || 'none',
      systemPromptVersion,
      maxInputTokens,
      toolResultVersion,
      createdAt: Date.now(),
      lastAccessedAt: Date.now(),
      ttlMs: cfg.cacheTtlMs,
    },
    cfg.cacheMaxEntries
  );

  markTraceTimestamp(correlationId, 'contextCompilationEndAt');
  recordTraceMetrics(correlationId, {
    contextHash,
    contextCacheHit: false,
    retrievalCacheHit,
    estimatedInputTokens,
  });

  return {
    systemContext,
    userContext,
    sourceRefs,
    contextHash,
    estimatedInputTokens,
    cacheHit: false,
    retrievalCacheHit,
    integrityReport,
    mode,
  };
}
