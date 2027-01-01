/**
 * @fileoverview Requirement Traceability Matrix extractor and persistence helper.
 *
 * Parses explicit user requirements from the prompt and non-duplicative technical items
 * from `plan.md` / `requirements.md`, assigning ownership and priority while guarding
 * against requirement invention (such as fabricating authentication when not requested).
 */
import { prisma } from '../../../db';

/**
 * Provenance classification for a tracked requirement item.
 */
export type RequirementCategory =
  | 'EXPLICIT_USER'
  | 'DERIVED'
  | 'NECESSARY_TECHNICAL'
  | 'ASSUMPTION';

/**
 * Computes Jaccard token similarity (range `[0, 1]`) over alphanumeric tokens of length >= 2
 * to deduplicate near-identical clauses across prompt and specification documents.
 */
function computeTextSimilarity(a: string, b: string): number {
  const tokA = new Set(String(a || '').toLowerCase().split(/\W+/).filter((t) => t.length >= 2));
  const tokB = new Set(String(b || '').toLowerCase().split(/\W+/).filter((t) => t.length >= 2));
  if (tokA.size === 0 || tokB.size === 0) return 0;
  let inter = 0;
  for (const t of tokA) if (tokB.has(t)) inter++;
  const union = tokA.size + tokB.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Section 4 & 4.1: Builds Queen's Requirement Traceability Matrix from the original user prompt.
 * Never invents mandatory requirements from unrelated assumptions (e.g. persistence alone does NOT create auth).
 */
export async function extractRequirementTraceabilityMatrix(params: {
  conversationId: string;
  pipelineRunId?: string;
  userPrompt: string;
  planMd?: string;
  requirementsMd?: string;
}) {
  const { conversationId, pipelineRunId, userPrompt, planMd = '', requirementsMd = '' } = params;

  const candidateClauses: Array<{
    text: string;
    priority: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
    category: RequirementCategory;
    owner: string;
    verificationMethod: string;
  }> = [];

  // Split user prompt cleanly into discrete explicit requirement clauses
  const rawSentences = (userPrompt || '')
    .replace(/\r\n/g, '\n')
    .split(/(?:\n+|;\s*|\.\s+|\band\s+(?=(?:persist|support|include|require|add|implement|with)\b))/i)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6);

  for (const clause of rawSentences) {
    const lower = clause.toLowerCase();
    const isPriorityCrit = /\b(?:must|required|critical|persist|security|auth|database|drag)\b/i.test(lower);
    // Infer primary responsible stage from domain keywords (later checks override earlier defaults).
    let owner = 'Architect';
    if (/\b(?:ui|layout|drag|drop|card|column|theme|responsive|view)\b/i.test(lower)) owner = 'Designer';
    if (/\b(?:database|sql|prisma|persist|api|endpoint|server|ordering|order|position)\b/i.test(lower)) owner = 'System';
    if (/\b(?:auth|jwt|login|session|password|security)\b/i.test(lower)) owner = 'Security';
    if (/\b(?:blueprint|contract|spec)\b/i.test(lower)) owner = 'Blueprinter';

    candidateClauses.push({
      text: clause,
      priority: isPriorityCrit ? 'CRITICAL' : 'HIGH',
      category: 'EXPLICIT_USER',
      owner,
      verificationMethod: 'Specification Traceability + Executed Verification',
    });
  }

  // Extract explicit FR-xxx items from requirements.md / plan.md ONLY when explicitly stated (never inventing auth!)
  const combinedSpecs = `${planMd}\n${requirementsMd}`;
  const frLines = combinedSpecs.matchAll(/^\s*(?:\d+\.\s*|\-\s*)(?:FR-\d+\s*:\s*)?([^\n]{12,180})$/gim);
  for (const m of frLines) {
    const line = m[1].trim();
    if (/^(?:priority|depends on|description|responsibility|owned files|acceptance|features)/i.test(line)) {
      continue;
    }
    // Section 4.1 Prevent Requirement Invention: ignore synthetic auth sentences unless user prompt mentioned auth
    const userAskedAuth = /\b(?:auth|authentication|login|sign\s*in|jwt|oauth|session|user\s+account)\b/i.test(
      userPrompt
    );
    if (/\b(?:auth|authentication|login|sign\s*in|jwt|user\s+account)\b/i.test(line) && !userAskedAuth) {
      continue;
    }
    // Skip near-duplicates (Jaccard >= 0.72) and cap matrix size at 12 items to keep traceability focused.
    if (
      candidateClauses.some((c) => computeTextSimilarity(c.text, line) >= 0.72) ||
      candidateClauses.length >= 12
    ) {
      continue;
    }
    candidateClauses.push({
      text: line,
      priority: 'HIGH',
      category: 'NECESSARY_TECHNICAL',
      owner: 'Architect',
      verificationMethod: 'Contract Validation',
    });
  }

  const createdOrUpdated = [];
  for (let i = 0; i < candidateClauses.length; i++) {
    const item = candidateClauses[i];
    const reqCode = `R-${String(i + 1).padStart(2, '0')}`;
    const row = await prisma.requirementTraceItem.upsert({
      where: { conversationId_reqCode: { conversationId, reqCode } },
      create: {
        conversationId,
        pipelineRunId: pipelineRunId || null,
        reqCode,
        originalRequirement: item.text,
        interpretation: item.text,
        priority: item.priority,
        category: item.category,
        acceptanceCriteria: `Observable verification that "${item.text}" is fulfilled cleanly`,
        responsibleAgent: item.owner,
        verificationMethod: item.verificationMethod,
        status: 'NOT_ANALYSED',
      },
      update: {
        originalRequirement: item.text,
        category: item.category,
      },
    });
    createdOrUpdated.push(row);
  }

  return createdOrUpdated;
}
