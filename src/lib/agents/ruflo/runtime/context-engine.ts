import crypto from 'crypto';
import { prisma } from '../../../db';
import { onVfsFileMutated, readVirtualFilesBatch } from '../vfs';
import { getStageContract } from '../contracts/registry';
import { extractMdSection } from '../coder-context';
import { getPerformanceConfig } from './perf-config';
import { markTraceTimestamp, recordCacheEvent, recordTraceMetrics } from './telemetry';

export const CONTEXT_COMPILER_VERSION = '2.0.0';

export interface ContextIntegrityReport {
  preservedRequirements: string[];
  preservedDecisions: string[];
  removedDuplicates: number;
  excludedIrrelevantCount: number;
  truncatedSections: string[];
  estimatedTokens: number;
  cacheHit: boolean;
  cacheKey: string;
}

export interface CompiledAgentContext {
  layer1Bootstrap: string;
  layer2Task: string;
  compiledText: string;
  dependsOnArtifacts: string[];
  integrityReport: ContextIntegrityReport;
}

interface CacheEntry {
  compiled: CompiledAgentContext;
  dependsOnArtifacts: Set<string>;
  conversationId: string;
  createdAt: number;
  lastAccessedAt: number;
}

const globalContextCache = global as unknown as {
  __autocoderContextCache?: Map<string, CacheEntry>;
  __autocoderPromptPrefixCache?: Map<string, string>;
};

function getCache(): Map<string, CacheEntry> {
  if (!globalContextCache.__autocoderContextCache) {
    globalContextCache.__autocoderContextCache = new Map();
    onVfsFileMutated((conversationId, filePath) => {
      invalidateContextCacheForArtifact(conversationId, filePath);
    });
  }
  return globalContextCache.__autocoderContextCache;
}

function getPrefixCache(): Map<string, string> {
  if (!globalContextCache.__autocoderPromptPrefixCache) {
    globalContextCache.__autocoderPromptPrefixCache = new Map();
  }
  return globalContextCache.__autocoderPromptPrefixCache;
}

/**
 * Section 5: Precompiles stable, deterministic system prompt prefixes keyed by agent & tool config.
 * Keeping system prompts byte-for-byte stable lets Ollama/llama.cpp reuse its KV prefix cache across turns!
 */
export function getPrecompiledSystemPrompt(params: {
  agentName: string;
  basePrompt: string;
  constraintsBlock?: string;
  toolsSignature?: string;
  toolsGuidance?: string;
}): string {
  const key = `${params.agentName}::${params.toolsSignature || 'notools'}::${crypto
    .createHash('md5')
    .update(`${params.basePrompt}|${params.constraintsBlock || ''}|${params.toolsGuidance || ''}`)
    .digest('hex')
    .slice(0, 12)}`;

  const cache = getPrefixCache();
  const cached = cache.get(key);
  if (cached) return cached;

  const built = [params.basePrompt, params.constraintsBlock || '', params.toolsGuidance || '']
    .filter(Boolean)
    .join('\n\n');

  if (cache.size > 64) {
    const firstKey = cache.keys().next().value;
    if (firstKey) cache.delete(firstKey);
  }
  cache.set(key, built);
  return built;
}

/**
 * Role-based selective section filtering for Layer 2 Task Context.
 * Instead of injecting every entire document into every agent, slices strictly relevant sections
 * while ALWAYS preserving Tech Stack, EXPLICIT requirements, and Queen ACCEPTED decisions.
 */
function selectRelevantArtifactSlice(params: {
  agentName: string;
  artifactName: string;
  content: string;
  targetFile?: string;
}): { slice: string; excludedSections: number } {
  const { agentName, artifactName, content, targetFile } = params;
  const trimmed = content.trim();
  if (!trimmed) return { slice: '', excludedSections: 0 };

  // Fast path if artifact is already compact (< 3500 chars)
  if (trimmed.length <= 3500) {
    return { slice: trimmed, excludedSections: 0 };
  }

  if (agentName === 'System' && artifactName === 'architecture.md') {
    const picked = [
      extractMdSection(trimmed, 'Tech Stack'),
      extractMdSection(trimmed, 'Project Files') || extractMdSection(trimmed, 'Project Folder Structure'),
      extractMdSection(trimmed, 'Modules'),
    ].filter(Boolean);
    if (picked.length > 0) {
      return { slice: picked.join('\n\n'), excludedSections: 1 };
    }
  }

  if (agentName === 'Designer' && artifactName === 'architecture.md') {
    const picked = [
      extractMdSection(trimmed, 'Tech Stack'),
      extractMdSection(trimmed, 'Project Folder Structure'),
      extractMdSection(trimmed, 'Modules'),
    ].filter(Boolean);
    if (picked.length > 0) {
      return { slice: picked.join('\n\n'), excludedSections: 1 };
    }
  }

  if (agentName === 'Security') {
    if (artifactName === 'architecture.md') {
      const picked = [
        extractMdSection(trimmed, 'Tech Stack'),
        extractMdSection(trimmed, 'Modules'),
      ].filter(Boolean);
      if (picked.length > 0) return { slice: picked.join('\n\n'), excludedSections: 2 };
    }
    if (artifactName === 'backend_spec.md') {
      const picked = [
        extractMdSection(trimmed, 'API Endpoints'),
        extractMdSection(trimmed, 'Middleware'),
      ].filter(Boolean);
      if (picked.length > 0) return { slice: picked.join('\n\n'), excludedSections: 2 };
    }
  }

  if (agentName === 'Coder' && targetFile) {
    const isBackendFile = /(?:api\/|server\/|route\.|schema\.prisma|db|service|auth)/i.test(targetFile);
    if (artifactName === 'ui_spec.md' && isBackendFile) {
      return { slice: '[Omitted UI visual spec for backend file; request on demand if needed]', excludedSections: 1 };
    }
  }

  return { slice: trimmed, excludedSections: 0 };
}

/**
 * Section 4.1, 4.2, 4.4 & 4.5: Compiles & caches 3-layer Context Package cleanly.
 * Cache key includes project identity, agent role, target file, artifact version hashes,
 * requirement version sum, decision count/updatedAt, and compiler version.
 */
export async function compileAgentContext(params: {
  conversationId: string;
  agentName: string;
  userPromptText: string;
  targetFile?: string;
  correlationId?: string;
  customDirectives?: string;
}): Promise<CompiledAgentContext> {
  const { conversationId, agentName, userPromptText, targetFile, correlationId, customDirectives } = params;
  const cfg = getPerformanceConfig();

  markTraceTimestamp(correlationId, 'contextRetrievalStartAt');

  let requiredArtifacts: string[] = [];
  try {
    requiredArtifacts = getStageContract(agentName).inputArtifacts.map((i) => i.name);
  } catch {
    requiredArtifacts = [];
  }

  // Single batched DB read for upstream artifacts + parallel authoritative requirements & decisions
  const [artifactMap, requirements, decisions] = await Promise.all([
    readVirtualFilesBatch(conversationId, requiredArtifacts),
    prisma.requirementTraceItem
      .findMany({
        where: { conversationId },
        orderBy: { reqCode: 'asc' },
      })
      .catch(() => []),
    prisma.collaborationIssue
      .findMany({
        where: { conversationId, status: { in: ['ACCEPTED', 'OPEN', 'CHALLENGED', 'REVISED'] } },
        orderBy: { updatedAt: 'desc' },
        take: 15,
      })
      .catch(() => []),
  ]);

  markTraceTimestamp(correlationId, 'contextRetrievalEndAt');

  // Compute precise version signature for version-aware caching
  const artifactVersionSig = requiredArtifacts
    .map((name) => {
      const val = artifactMap.get(name) || '';
      return `${name}:${crypto.createHash('md5').update(val).digest('hex').slice(0, 8)}`;
    })
    .join('|');
  const reqSig = requirements.map((r: any) => `${r.reqCode}@v${r.version || 1}:${r.status}`).join(',');
  const decSig = decisions.map((d) => `${d.issueCode}:${d.status}`).join(',');
  const promptSig = crypto.createHash('md5').update(userPromptText || '').digest('hex').slice(0, 8);
  const customSig = customDirectives
    ? crypto.createHash('md5').update(customDirectives).digest('hex').slice(0, 8)
    : 'none';

  const cacheKey = [
    conversationId,
    agentName,
    targetFile || '_',
    promptSig,
    artifactVersionSig || 'noart',
    reqSig || 'noreq',
    decSig || 'nodec',
    customSig,
    CONTEXT_COMPILER_VERSION,
  ].join('::');

  const cache = getCache();
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.createdAt < cfg.cacheTtlMs) {
    cached.lastAccessedAt = Date.now();
    recordCacheEvent('HIT');
    markTraceTimestamp(correlationId, 'contextCompilationEndAt');
    recordTraceMetrics(correlationId, { contextCacheHit: true });
    return {
      ...cached.compiled,
      integrityReport: {
        ...cached.compiled.integrityReport,
        cacheHit: true,
      },
    };
  }

  recordCacheEvent('MISS');

  // Layer 1: Lightweight Bootstrap Context
  const layer1Bootstrap = [
    `=== LAYER 1: BOOTSTRAP CONTEXT ===`,
    `Agent: ${agentName}${targetFile ? ` | Target File: ${targetFile}` : ''}`,
    `Objective: ${(userPromptText || '').trim()}`,
  ].join('\n');

  // Preserve ALL EXPLICIT / CRITICAL requirements and Queen ACCEPTED decisions (Section 4.5 Integrity)
  const mandatoryReqs = requirements.filter((r: any) =>
    ['EXPLICIT', 'EXPLICIT_USER', 'DERIVED', 'NECESSARY_TECHNICAL'].includes(String(r.category).toUpperCase()) ||
    r.priority === 'CRITICAL'
  );
  const acceptedDecisions = decisions.filter((d) => d.status === 'ACCEPTED' && d.decisionSummary);
  const openIssues = decisions.filter((d) => d.status !== 'ACCEPTED');

  const taskParts: string[] = [];
  if (mandatoryReqs.length > 0) {
    taskParts.push(
      `=== AUTHORITATIVE REQUIREMENTS (MANDATORY) ===\n` +
        mandatoryReqs.map((r: any) => `- [${r.reqCode} v${r.version || 1} | ${r.category}] ${r.originalRequirement}`).join('\n')
    );
  }
  if (acceptedDecisions.length > 0) {
    taskParts.push(
      `=== QUEEN APPROVED DECISIONS (AUTHORITATIVE) ===\n` +
        acceptedDecisions.map((d) => `- [${d.issueCode}] ${d.decisionSummary} (Owner: ${d.responsibleOwner || 'Stage'})`).join('\n')
    );
  }
  if (openIssues.length > 0) {
    taskParts.push(
      `=== RELEVANT OPEN/CHALLENGED ISSUES ===\n` +
        openIssues.map((d) => `- [${d.issueCode} | ${d.status}] ${d.problem}`).join('\n')
    );
  }

  let excludedIrrelevantCount = 0;
  let removedDuplicates = 0;
  const seenBlocks = new Set<string>();
  const truncatedSections: string[] = [];

  for (const artifactPath of requiredArtifacts) {
    const raw = artifactMap.get(artifactPath) || '';
    if (!raw.trim()) continue;
    const { slice, excludedSections } = selectRelevantArtifactSlice({
      agentName,
      artifactName: artifactPath,
      content: raw,
      targetFile,
    });
    excludedIrrelevantCount += excludedSections;

    const dedupKey = crypto.createHash('md5').update(slice).digest('hex');
    if (seenBlocks.has(dedupKey)) {
      removedDuplicates++;
      continue;
    }
    seenBlocks.add(dedupKey);
    taskParts.push(`=== ARTIFACT: ${artifactPath} ===\n${slice}\n=== END ARTIFACT: ${artifactPath} ===`);
  }

  if (customDirectives && customDirectives.trim()) {
    taskParts.push(`=== DIRECTIVES ===\n${customDirectives.trim()}`);
  }

  let layer2Task = taskParts.join('\n\n');

  // Budget enforcement: trim large prose ONLY from trailing artifact sections, NEVER dropping mandatory reqs/decisions
  if (layer2Task.length > cfg.taskContextBudgetChars && taskParts.length > 2) {
    const preservedHeaderCount =
      (mandatoryReqs.length > 0 ? 1 : 0) + (acceptedDecisions.length > 0 ? 1 : 0);
    const preservedHead = taskParts.slice(0, preservedHeaderCount).join('\n\n');
    const remainingBudget = Math.max(2000, cfg.taskContextBudgetChars - preservedHead.length - 120);
    const tail = taskParts.slice(preservedHeaderCount).join('\n\n');
    if (tail.length > remainingBudget) {
      truncatedSections.push('Tail artifact prose trimmed to context budget (Layer 3 on-demand available)');
      layer2Task = [
        preservedHead,
        tail.slice(0, remainingBudget) + `\n... [Trimmed ${tail.length - remainingBudget} chars; full source retrievable via Context-on-Demand]`,
      ]
        .filter(Boolean)
        .join('\n\n');
    }
  }

  const compiledText = `${layer1Bootstrap}\n\n${layer2Task}`.trim();
  const estimatedTokens = Math.ceil(compiledText.length / 4);

  const compiled: CompiledAgentContext = {
    layer1Bootstrap,
    layer2Task,
    compiledText,
    dependsOnArtifacts: requiredArtifacts,
    integrityReport: {
      preservedRequirements: mandatoryReqs.map((r: any) => r.reqCode),
      preservedDecisions: acceptedDecisions.map((d) => d.issueCode),
      removedDuplicates,
      excludedIrrelevantCount,
      truncatedSections,
      estimatedTokens,
      cacheHit: false,
      cacheKey,
    },
  };

  // Bounded LRU cache eviction
  while (cache.size >= cfg.cacheMaxEntries) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [k, entry] of cache.entries()) {
      if (entry.lastAccessedAt < oldestTime) {
        oldestTime = entry.lastAccessedAt;
        oldestKey = k;
      }
    }
    if (oldestKey) cache.delete(oldestKey);
    else break;
  }

  cache.set(cacheKey, {
    compiled,
    dependsOnArtifacts: new Set(requiredArtifacts.map((a) => a.toLowerCase())),
    conversationId,
    createdAt: Date.now(),
    lastAccessedAt: Date.now(),
  });

  markTraceTimestamp(correlationId, 'contextCompilationEndAt');
  recordTraceMetrics(correlationId, { contextCacheHit: false });

  return compiled;
}

/**
 * Section 4.4: Precise cache invalidation — invalidates ONLY cached entries for this conversation
 * that actually depend on the modified artifact. Unrelated cached contexts stay warm!
 */
export function invalidateContextCacheForArtifact(conversationId: string, artifactPath: string): number {
  const cache = getCache();
  const norm = artifactPath.trim().toLowerCase();
  let evicted = 0;

  for (const [key, entry] of cache.entries()) {
    if (entry.conversationId === conversationId && entry.dependsOnArtifacts.has(norm)) {
      cache.delete(key);
      evicted++;
      recordCacheEvent('INVALIDATION');
    }
  }
  return evicted;
}

export function invalidateAllContextCache(conversationId?: string): number {
  const cache = getCache();
  if (!conversationId) {
    const count = cache.size;
    cache.clear();
    return count;
  }
  let evicted = 0;
  for (const [key, entry] of cache.entries()) {
    if (entry.conversationId === conversationId) {
      cache.delete(key);
      evicted++;
      recordCacheEvent('INVALIDATION');
    }
  }
  return evicted;
}

/**
 * Section 4.3: Layer 3 Context-on-Demand resolver.
 * Retrieves specific sections, schemas, artifacts, or Meeting Room history only when requested.
 */
export async function resolveExtendedContextOnDemand(params: {
  conversationId: string;
  kind: 'DATABASE_SCHEMA' | 'ARTIFACT_SECTION' | 'FULL_ARTIFACT' | 'MEETING_HISTORY';
  artifactName?: string;
  sectionName?: string;
}): Promise<{ content: string; truncated: boolean; source: string }> {
  const cfg = getPerformanceConfig();
  const { conversationId, kind, artifactName, sectionName } = params;

  if (kind === 'DATABASE_SCHEMA') {
    const files = await readVirtualFilesBatch(conversationId, ['prisma/schema.prisma', 'backend_spec.md']);
    const prismaContent = files.get('prisma/schema.prisma');
    if (prismaContent) {
      const sliced = prismaContent.slice(0, cfg.extendedContextLimitChars);
      return { content: sliced, truncated: prismaContent.length > sliced.length, source: 'prisma/schema.prisma' };
    }
    const backendContent = files.get('backend_spec.md') || '';
    const dbSec = extractMdSection(backendContent, 'Database Design') || backendContent;
    const sliced = dbSec.slice(0, cfg.extendedContextLimitChars);
    return { content: sliced, truncated: dbSec.length > sliced.length, source: 'backend_spec.md#Database Design' };
  }

  if (kind === 'ARTIFACT_SECTION' && artifactName && sectionName) {
    const files = await readVirtualFilesBatch(conversationId, [artifactName]);
    const full = files.get(artifactName) || '';
    const sec = extractMdSection(full, sectionName) || '';
    const sliced = sec.slice(0, cfg.extendedContextLimitChars);
    return { content: sliced, truncated: sec.length > sliced.length, source: `${artifactName}#${sectionName}` };
  }

  if (kind === 'FULL_ARTIFACT' && artifactName) {
    const files = await readVirtualFilesBatch(conversationId, [artifactName]);
    const full = files.get(artifactName) || '';
    const sliced = full.slice(0, cfg.extendedContextLimitChars);
    return { content: sliced, truncated: full.length > sliced.length, source: artifactName };
  }

  if (kind === 'MEETING_HISTORY') {
    const room = await prisma.meetingRoom.findFirst({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
    });
    if (!room) return { content: '', truncated: false, source: 'meetingRoom:none' };
    const msgs = await prisma.meetingMessage.findMany({
      where: { roomId: room.id },
      orderBy: { createdAt: 'desc' },
      take: 25,
      select: { authorName: true, messageType: true, content: true, createdAt: true },
    });
    const text = msgs
      .reverse()
      .map((m) => `[${m.authorName} | ${m.messageType}]: ${m.content}`)
      .join('\n')
      .slice(0, cfg.extendedContextLimitChars);
    return { content: text, truncated: false, source: `meetingRoom:${room.id}` };
  }

  return { content: '', truncated: false, source: 'unknown' };
}
