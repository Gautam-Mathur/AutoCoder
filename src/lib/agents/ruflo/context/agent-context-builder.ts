/**
 * @file Unified agent context assembly pipeline for Ruflo stages.
 * Coordinates VFS/DB/continuity/SSD retrieval, two-tier caching (Layer A retrieval
 * + Layer B context pack), P0–P7 priority token packing, and pre-inference integrity gating.
 */
import { prisma } from '../../../db';
import { findAcceptedArtifactSummaries } from '../pipeline-state-repo';
import { AGENT_DEFS } from '../agents';
import { getStageContract } from '../contracts/registry';
import { createContentHash } from '../contracts/fingerprints';
import { getPrecompiledSystemPrompt } from './prompt-prefix-cache';
import { getPerformanceConfig } from '../runtime/perf-config';
import { markTraceTimestamp, recordTraceMetrics } from '../runtime/telemetry';
import { readVirtualFilesBatch, onVfsFileMutated } from '../vfs';
import { extractMdSection } from '../markdown-utils';
import { SECURITY_BOUNDARY_NOTICE, type ContextSourceRef } from './context-types';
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
import { buildRaidRoleHeader, buildRaidStageContract, formatProvenanceTag } from './prompting/composer';

/**
 * Input configuration for assembling an agent's execution context via {@link buildAgentContext}.
 */
export interface BuildAgentContextInput {
  conversationId: string;
  pipelineRunId: string;
  agentName: string;
  mode?: InteractionMode;
  stageName?: string;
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

export type { ContextSourceRef };

/**
 * Compiled system and user context payload returned by {@link buildAgentContext}.
 */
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

/** Process-global guard ensuring the VFS mutation invalidation listener is registered once. */
const globalHookRegistered = global as unknown as { __autocoderContextVfsHook?: boolean };
if (!globalHookRegistered.__autocoderContextVfsHook) {
  globalHookRegistered.__autocoderContextVfsHook = true;
  // Automatically invalidate layered context caches and continuity records whenever a VFS file mutates
  onVfsFileMutated((conversationId, filePath) => {
    invalidateContextLayers({ conversationId, changedVfsPath: filePath });
    invalidateContinuityBySource({ conversationId, sourceFilePath: filePath });
  });
}

/**
 * Filters large upstream specification artifacts down to role-relevant markdown sections
 * for downstream stages while preserving target source files verbatim for `Coder` / `Debugger`.
 *
 * @param params - Role name, artifact path, raw content, and optional target file.
 * @returns Filtered excerpt or full content.
 */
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
 * Shared Agent Context Builder for direct pipeline EXECUTION inflow:
 * Authoritative requirements, stage contract, accepted upstream artifacts, VFS files, compact continuity, and SSD memory.
 */
export async function buildAgentContext(
  input: BuildAgentContextInput
): Promise<BuiltAgentContext> {
  const {
    conversationId,
    pipelineRunId,
    agentName,
    mode = 'EXECUTION',
    stageName = agentName,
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
    basePrompt: [
      buildRaidRoleHeader({
        agentName,
        role: def.role,
        identity: def.identity,
        specialization: def.specialization,
        roleBoundaries: def.roleBoundaries,
      }),
      buildRaidStageContract(def.systemPrompt),
    ]
      .filter(Boolean)
      .join('\n\n'),
    constraintsBlock: 'Output strictly matches required stage contract schema.',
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

  const [vfsContents, requirements, acceptedArtifacts, continuity, ssdMemory] = await Promise.all([
    readVirtualFilesBatch(conversationId, candidateFilePaths),
    prisma.requirementTraceItem
      .findMany({ where: { conversationId }, orderBy: { reqCode: 'asc' } })
      .catch(() => []),
    findAcceptedArtifactSummaries(conversationId, pipelineRunId).catch(() => []),
    getOrRebuildAgentContinuity({
      conversationId,
      pipelineRunId,
      agentName,
      mode,
      stageName,
      assignment,
    }),
    retrieveRelevantSsdMemoryBlock({
      conversationId,
      pipelineRunId,
      agentName,
      assignment,
      targetFile,
      limit: 5,
    }).catch(() => ({ block: '', matchedKeys: [] })),
  ]);

  markTraceTimestamp(correlationId, 'contextRetrievalEndAt');

  // Build deterministic composite cache key incorporating live file hashes, prompt/compiler versions, and scope
  const liveArtifactHashes: Record<string, string> = {};
  for (const fp of candidateFilePaths) {
    const raw = vfsContents.get(fp);
    if (raw !== undefined) {
      liveArtifactHashes[fp] = createContentHash(raw);
    }
  }

  const workspaceSnapshotHash = createContentHash(
    Object.keys(liveArtifactHashes)
      .sort()
      .map((k) => `${k}:${liveArtifactHashes[k]}`)
      .join('|')
  );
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
    assignmentHash: createContentHash(assignment).slice(0, 12),
    workspaceSnapshotHash,
    contractFingerprint: `${stageName}:${requiredArtifactNames.join(',')}`,
    artifactHashes: liveArtifactHashes,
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

  // Re-validate cached context packs against the integrity gate before serving to ensure live hash/scope parity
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
  // Deduplicate source provenance refs by (kind, id, version, contentHash)
  const sourceRefs: ContextSourceRef[] = [];
  const seenSourceKeys = new Set<string>();
  /**
   * Registers a {@link ContextSourceRef} if its composite provenance key has not been recorded.
   */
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

  // P2: Mandatory Requirements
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
  if (p2Lines.length > 0) {
    prioritySections.push({
      id: 'p2-mandatory-authority',
      priority: 'P2',
      label: 'Mandatory Requirements',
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
  if (continuity.establishedFacts.length > 0) {
    p5Parts.push(
      `=== CONTINUITY SUMMARY (v${continuity.version}) ===\n` +
        continuity.establishedFacts
          .slice(0, 8)
          .map((f) => `- ${evidenceTag} ${f.statement}`)
          .join('\n')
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

  // P7: Custom directives / background
  if (customDirectives && customDirectives.trim()) {
    prioritySections.push({
      id: 'p7-directives',
      priority: 'P7',
      label: 'Additional Directives',
      content: customDirectives.trim(),
    });
  }

  // Reserve system prompt tokens first so user context packing strictly fits within remaining window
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
      scopeHash,
      systemContext,
      userContext,
      sourceRefs,
      contextHash,
      estimatedInputTokens,
      dependsOnPaths,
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
