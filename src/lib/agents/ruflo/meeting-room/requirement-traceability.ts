import { prisma } from '../../../db';
import { computeTextSimilarity } from './room-service';
import type { RequirementCategory } from './types';
import { safeJsonParse } from './solution-mandates';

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

/**
 * Section 4.2: Queen evaluates whether an artifact or solution actually fulfils mandatory user requirements.
 */
export async function verifyQueenRequirementCompliance(params: {
  conversationId: string;
  deliverableContent: string;
  artifactName?: string;
}) {
  const { conversationId, deliverableContent, artifactName } = params;
  const reqs = await prisma.requirementTraceItem.findMany({
    where: { conversationId },
    orderBy: { reqCode: 'asc' },
  });

  const lowerContent = (deliverableContent || '').toLowerCase();
  const missingReqCodes: string[] = [];
  const satisfiedReqCodes: string[] = [];

  for (const r of reqs) {
    if (r.category !== 'EXPLICIT_USER' && r.priority !== 'CRITICAL') continue;

    // Key domain signal check: ensure key technical requirement terms aren't omitted or negated
    const tokens = r.originalRequirement
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 4 && !['with', 'that', 'this', 'from', 'build', 'after', 'must', 'have'].includes(w));

    const hitCount = tokens.filter((t) => lowerContent.includes(t)).length;
    const minNeeded = Math.max(1, Math.ceil(tokens.length * 0.35));

    // Special strict check: persistence / ordering must not rely solely on client-only state without server contract
    const asksPersistOrder =
      /\b(?:persist|persistence|database|server)\b/i.test(r.originalRequirement) &&
      /\b(?:order|ordering|position|drag)\b/i.test(r.originalRequirement);
    const hasServerPersistenceSignal =
      /\b(?:position|sortorder|order_index|database|prisma|sql|api|route\.ts|backend|transaction|server)\b/i.test(
        lowerContent
      );

    // Special strict check: explicit auth must not declare Authentication: None
    const asksAuth = /\b(?:auth|authentication|jwt|login)\b/i.test(r.originalRequirement);
    const declaresNoneAuth = /authentication\*{0,2}\s*:\s*none\b/i.test(lowerContent);

    if (hitCount < minNeeded || (asksPersistOrder && !hasServerPersistenceSignal) || (asksAuth && declaresNoneAuth)) {
      missingReqCodes.push(r.reqCode);
      await prisma.requirementTraceItem.update({
        where: { id: r.id },
        data: {
          status: 'FAILED',
          complianceNotes: `Mandatory requirement ${r.reqCode} not demonstrably fulfilled in ${artifactName || 'deliverable'}.`,
        },
      });
    } else {
      satisfiedReqCodes.push(r.reqCode);
      if (artifactName) {
        const prevArtifacts = safeJsonParse<string[]>(r.relatedArtifactsJson, []);
        if (!prevArtifacts.includes(artifactName)) prevArtifacts.push(artifactName);
        await prisma.requirementTraceItem.update({
          where: { id: r.id },
          data: {
            relatedArtifactsJson: JSON.stringify(prevArtifacts),
            ...(r.status === 'NOT_ANALYSED' ? { status: 'UNDER_DISCUSSION' } : {}),
          },
        });
      }
    }
  }

  const compliant = missingReqCodes.length === 0;
  return {
    compliant,
    missingReqCodes,
    satisfiedReqCodes,
    complianceSummary: compliant
      ? `All ${satisfiedReqCodes.length} mandatory explicit requirement(s) addressed.`
      : `Compliance FAIL: Missing/contradicted requirement(s): ${missingReqCodes.join(', ')}.`,
  };
}
