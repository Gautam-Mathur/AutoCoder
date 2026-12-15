import crypto from 'crypto';
import { isSemanticallyDuplicateMessage } from './room-service';

export const SECURITY_INVARIANTS_VERSION = 'v1.0.0';

export interface MandatorySecurityInvariant {
  id: string;
  title: string;
  description: string;
  keywords: RegExp;
}

export const MANDATORY_SECURITY_INVARIANTS: readonly MandatorySecurityInvariant[] = [
  {
    id: 'SEC-INV-01',
    title: 'Protected Route Authentication & Authz',
    description: 'Non-public mutating or user-scoped API endpoints must enforce authentication/authorization checks.',
    keywords: /\b(?:unauthenticated|missing auth|no auth|jwt|middleware|authorization|protected route|unauthorized access|bypass|access control|auth:\s*none)\b/i,
  },
  {
    id: 'SEC-INV-02',
    title: 'Credential & Token Hygiene',
    description: 'Passwords must be hashed and tokens signed/verified using validated mechanisms (no plaintext passwords or insecure storage).',
    keywords: /\b(?:plaintext password|password hash|bcrypt|argon2|token verification|secret|session fixation|csrf)\b/i,
  },
  {
    id: 'SEC-INV-03',
    title: 'Input Validation & Injection Prevention',
    description: 'External inputs/queries must be validated/parameterized against SQLi, XSS, or path traversal.',
    keywords: /\b(?:sql injection|sqli|xss|path traversal|input validation|sanitiz|schema validation)\b/i,
  },
  {
    id: 'SEC-INV-04',
    title: 'Secret Exposure & Environment Boundary',
    description: 'API keys, signing secrets, and database credentials must never be hardcoded or leaked to client bundles.',
    keywords: /\b(?:hardcoded secret|api key leak|expose secret|client bundle|env var)\b/i,
  },
  {
    id: 'SEC-INV-05',
    title: 'Tenant & Resource Ownership Enforcement',
    description: 'User-owned or tenant-scoped resources must enforce ownership checks on read/update/delete.',
    keywords: /\b(?:idor|tenant isolation|ownership check|cross-tenant|privilege escalation)\b/i,
  },
];

export interface DraftSection {
  id: string;
  heading: string;
  level: number;
  content: string;
  sha256: string;
  startLine: number;
  endLine: number;
}

export interface DraftReviewBatch {
  batchIndex: number;
  totalBatches: number;
  sections: DraftSection[];
  sectionIds: string[];
  headings: string[];
  formattedContent: string;
}

export interface RequirementRefEntry {
  id: string;
  source: string;
  excerpt: string;
}

export interface RequirementReferenceIndex {
  entries: RequirementRefEntry[];
  validIdSet: Set<string>;
  headingSet: Set<string>;
  fileAndRouteSet: Set<string>;
  objectiveTerms: Set<string>;
  securityInvariantsVersion: string;
}

export interface GroundingValidationResult {
  valid: boolean;
  normalizedRef: string;
  matchedSource?: string;
  rejectionReason?: string;
}

export type FindingStatus = 'OPEN' | 'RESOLVED' | 'REINTRODUCED';

export interface StructuredReviewFinding {
  id: string;
  severity: 'CRITICAL' | 'ADVISORY';
  targetSection: string;
  requirementRef: string;
  validatedSource: string;
  issue: string;
  proposedFix: string;
  evidence: string;
  reportedBy: string[];
  status: FindingStatus;
  firstCycle: number;
  resolvedInCycle?: number;
  reintroducedInCycle?: number;
  reintroductionEvidence?: string;
}

const STOPWORDS = new Set([
  'that', 'this', 'with', 'from', 'have', 'missing', 'lack', 'regarding',
  'about', 'should', 'could', 'would', 'there', 'their', 'which', 'into',
  'section', 'draft', 'artifact', 'ensure', 'must', 'need', 'needs', 'without',
  'endpoint', 'endpoints', 'route', 'routes', 'despite', 'requirement',
]);

function sha256Short(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/**
 * Splits a markdown draft into stable section-indexed units outside code fences.
 */
export function parseDraftIntoSections(draftContent: string): DraftSection[] {
  const normalized = (draftContent || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const headingPositions: Array<{ lineIdx: number; level: number; heading: string }> = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = trimmed.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (match) {
      headingPositions.push({
        lineIdx: i,
        level: match[1].length,
        heading: match[2].trim(),
      });
    }
  }

  if (headingPositions.length === 0) {
    return [
      {
        id: 'SEC-01',
        heading: 'Document Body',
        level: 1,
        content: normalized,
        sha256: sha256Short(normalized),
        startLine: 1,
        endLine: Math.max(1, lines.length),
      },
    ];
  }

  const sections: DraftSection[] = [];
  if (headingPositions[0].lineIdx > 0) {
    const preamble = lines.slice(0, headingPositions[0].lineIdx).join('\n').trim();
    if (preamble) {
      sections.push({
        id: 'SEC-00',
        heading: 'Preamble',
        level: 1,
        content: preamble,
        sha256: sha256Short(preamble),
        startLine: 1,
        endLine: headingPositions[0].lineIdx,
      });
    }
  }

  for (let idx = 0; idx < headingPositions.length; idx++) {
    const cur = headingPositions[idx];
    const nextIdx = idx + 1 < headingPositions.length ? headingPositions[idx + 1].lineIdx : lines.length;
    const body = lines.slice(cur.lineIdx, nextIdx).join('\n').trimEnd();
    sections.push({
      id: `SEC-${String(idx + 1).padStart(2, '0')}`,
      heading: cur.heading,
      level: cur.level,
      content: body,
      sha256: sha256Short(body),
      startLine: cur.lineIdx + 1,
      endLine: nextIdx,
    });
  }

  return sections;
}

/**
 * Packs all draft sections into one or more ordered review batches so no bottom sections
 * are ever silently truncated when a draft exceeds a single prompt budget.
 */
export function buildDraftReviewBatches(
  sections: DraftSection[],
  maxCharsPerBatch: number = 9000
): DraftReviewBatch[] {
  if (sections.length === 0) return [];
  const cap = Math.max(1500, maxCharsPerBatch);
  const rawBatches: DraftSection[][] = [];
  let current: DraftSection[] = [];
  let currentLen = 0;

  for (const sec of sections) {
    const formattedLen = sec.content.length + 64;
    if (current.length > 0 && currentLen + formattedLen > cap) {
      rawBatches.push(current);
      current = [];
      currentLen = 0;
    }
    current.push(sec);
    currentLen += formattedLen;
  }
  if (current.length > 0) rawBatches.push(current);

  const totalBatches = rawBatches.length;
  return rawBatches.map((batchSections, idx) => {
    const sectionIds = batchSections.map((s) => s.id);
    const headings = batchSections.map((s) => s.heading);
    const formattedContent = batchSections
      .map((s) => `[${s.id} | ${s.heading} | sha:${s.sha256} | lines:${s.startLine}-${s.endLine}]\n${s.content}`)
      .join('\n\n');
    return {
      batchIndex: idx + 1,
      totalBatches,
      sections: batchSections,
      sectionIds,
      headings,
      formattedContent,
    };
  });
}

/**
 * Builds a deterministic index of valid requirement IDs, headings, files, routes,
 * objective requirements, and versioned security invariants.
 */
export function buildRequirementReferenceIndex(params: {
  upstreamArtifacts?: Record<string, string>;
  originalObjective?: string;
}): RequirementReferenceIndex {
  const { upstreamArtifacts = {}, originalObjective = '' } = params;
  const entries: RequirementRefEntry[] = [];
  const validIdSet = new Set<string>();
  const headingSet = new Set<string>();
  const fileAndRouteSet = new Set<string>();
  const objectiveTerms = new Set<string>();

  for (const inv of MANDATORY_SECURITY_INVARIANTS) {
    validIdSet.add(inv.id.toUpperCase());
    entries.push({
      id: inv.id,
      source: `Mandatory Security Invariants (${SECURITY_INVARIANTS_VERSION})`,
      excerpt: `${inv.title}: ${inv.description}`,
    });
  }

  if (originalObjective.trim()) {
    entries.push({
      id: 'USER-OBJECTIVE',
      source: 'Original User Objective',
      excerpt: originalObjective.trim().slice(0, 400),
    });
    validIdSet.add('USER-OBJECTIVE');
    validIdSet.add('ORIGINAL_OBJECTIVE');
    for (const token of originalObjective.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/)) {
      if (token.length >= 4 && !STOPWORDS.has(token)) objectiveTerms.add(token);
    }
  }

  for (const [artifactName, content] of Object.entries(upstreamArtifacts)) {
    if (!content) continue;
    const artKey = artifactName.toLowerCase();
    validIdSet.add(artKey);

    const lines = content.replace(/\r\n/g, '\n').split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
      if (headingMatch) {
        const h = headingMatch[1].trim();
        headingSet.add(h.toLowerCase());
        entries.push({
          id: `${artifactName}#${h}`,
          source: `${artifactName} (${trimmed})`,
          excerpt: trimmed,
        });
      }

      const reqIds = trimmed.match(/\b(?:FR|REQ|NFR|MOD|API|SEC-INV)-\d+\b/gi) || [];
      for (const id of reqIds) {
        const norm = id.toUpperCase();
        validIdSet.add(norm);
        entries.push({
          id: norm,
          source: artifactName,
          excerpt: trimmed.slice(0, 220),
        });
      }

      const routeOrFileMatches =
        trimmed.match(/(?:\/api\/[a-zA-Z0-9_\-\/\[\]:]+|[a-zA-Z0-9_\-\/]+\.(?:ts|tsx|js|jsx|prisma|md|json))/g) || [];
      for (const token of routeOrFileMatches) {
        fileAndRouteSet.add(token.toLowerCase());
      }
    }
  }

  return {
    entries,
    validIdSet,
    headingSet,
    fileAndRouteSet,
    objectiveTerms,
    securityInvariantsVersion: SECURITY_INVARIANTS_VERSION,
  };
}

/**
 * Validates that a finding's requirementRef maps to an actual indexed source
 * (approved plan/requirements/architecture or versioned security invariant).
 */
export function validateRequirementReference(params: {
  requirementRef?: string;
  issue: string;
  index: RequirementReferenceIndex;
  severity: 'CRITICAL' | 'ADVISORY';
}): GroundingValidationResult {
  const rawRef = String(params.requirementRef || '').trim();
  const normRef = rawRef.toLowerCase();

  // Direct ID check (FR-001, REQ-02, SEC-INV-01, USER-OBJECTIVE)
  const idMatch = rawRef.toUpperCase().match(/\b(?:FR|REQ|NFR|MOD|API|SEC-INV)-\d+\b|USER-OBJECTIVE|ORIGINAL_OBJECTIVE/);
  if (idMatch && params.index.validIdSet.has(idMatch[0])) {
    const entry = params.index.entries.find((e) => e.id.toUpperCase() === idMatch[0]);
    return {
      valid: true,
      normalizedRef: idMatch[0],
      matchedSource: entry ? `${entry.source}: ${entry.excerpt}` : idMatch[0],
    };
  }

  // Exact upstream artifact + heading/file/route mention inside requirementRef
  if (rawRef.length >= 3) {
    for (const entry of params.index.entries) {
      if (entry.id.startsWith('SEC-INV-')) continue;
      const sourceMatch =
        normRef.includes(entry.source.split(' ')[0].toLowerCase()) ||
        (entry.id.includes('#') && normRef.includes(entry.id.split('#')[1].toLowerCase()));
      if (sourceMatch) {
        // Verify either the artifact mentions a relevant subject keyword or requirementRef identifies the section cleanly
        const issueKeywords = params.issue
          .toLowerCase()
          .replace(/[^a-z0-9\s/_.-]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 4 && !STOPWORDS.has(w));
        const matchingEntry = params.index.entries.find(
          (e) =>
            e.source.toLowerCase().includes(entry.source.split(' ')[0].toLowerCase()) &&
            issueKeywords.some((kw) => e.excerpt.toLowerCase().includes(kw))
        );
        if (matchingEntry) {
          return {
            valid: true,
            normalizedRef: rawRef,
            matchedSource: `${matchingEntry.source}: ${matchingEntry.excerpt}`,
          };
        }
      }
    }

    for (const fr of params.index.fileAndRouteSet) {
      if (normRef.includes(fr) || params.issue.toLowerCase().includes(fr)) {
        const entry = params.index.entries.find((e) => e.excerpt.toLowerCase().includes(fr));
        if (entry) {
          return {
            valid: true,
            normalizedRef: rawRef,
            matchedSource: `${entry.source}: ${entry.excerpt}`,
          };
        }
      }
    }
  }

  // Mandatory versioned security invariant check (only when issue + ref actually match a known invariant)
  if (
    params.severity === 'CRITICAL' &&
    (rawRef.toUpperCase().includes('SEC-INV') || !rawRef)
  ) {
    const matchedInv = MANDATORY_SECURITY_INVARIANTS.find(
      (inv) => inv.keywords.test(params.issue) && (!rawRef || rawRef.toUpperCase().includes(inv.id))
    );
    if (matchedInv && (!rawRef || rawRef.toUpperCase().includes(matchedInv.id))) {
      return {
        valid: true,
        normalizedRef: matchedInv.id,
        matchedSource: `Mandatory Security Invariants (${params.index.securityInvariantsVersion}) ${matchedInv.id}: ${matchedInv.title}`,
      };
    }
  }

  return {
    valid: false,
    normalizedRef: rawRef || 'UNREFERENCED',
    rejectionReason: rawRef
      ? `Requirement reference "${rawRef}" could not be verified in approved upstream artifacts or mandatory security invariants (${params.index.securityInvariantsVersion}).`
      : 'Missing requirementRef; findings must cite an approved plan/requirements/architecture section, requirement ID, or security invariant.',
  };
}

/**
 * Consolidates overlapping findings from multiple reviewers into single tracked items.
 */
export function consolidateFindings(
  findings: StructuredReviewFinding[]
): StructuredReviewFinding[] {
  const merged: StructuredReviewFinding[] = [];
  const extractTerms = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4 && !STOPWORDS.has(w))
    );
  const extractIdentifiers = (s: string) =>
    new Set(
      (s.toLowerCase().match(/(?:\/api\/[a-z0-9_\-\/\[\]:]+|[a-z0-9_\-\/]+\.(?:ts|tsx|js|jsx|prisma))/g) || [])
    );

  for (const item of findings) {
    const itemTerms = extractTerms(item.issue);
    const itemIds = extractIdentifiers(item.issue);
    const existing = merged.find((m) => {
      if (m.status !== item.status) return false;
      if (m.targetSection.toLowerCase() !== item.targetSection.toLowerCase() && m.targetSection && item.targetSection) {
        return false;
      }
      const mIds = extractIdentifiers(m.issue);
      if (itemIds.size > 0 && mIds.size > 0) {
        const sharesId = Array.from(itemIds).some((id) => mIds.has(id));
        if (!sharesId) return false;
      }
      if (isSemanticallyDuplicateMessage(item.issue, [m.issue], 0.65)) return true;
      const mTerms = extractTerms(m.issue);
      if (itemTerms.size < 2 || mTerms.size < 2) return false;
      let overlap = 0;
      for (const t of itemTerms) if (mTerms.has(t)) overlap++;
      return overlap / Math.min(itemTerms.size, mTerms.size) >= 0.65;
    });

    if (existing) {
      for (const agent of item.reportedBy) {
        if (!existing.reportedBy.includes(agent)) existing.reportedBy.push(agent);
      }
      if (item.severity === 'CRITICAL') existing.severity = 'CRITICAL';
      if (item.proposedFix && !existing.proposedFix.includes(item.proposedFix)) {
        existing.proposedFix = `${existing.proposedFix}; ${item.proposedFix}`;
      }
      continue;
    }

    merged.push({ ...item, reportedBy: [...item.reportedBy] });
  }

  return merged;
}

/**
 * Attempts deterministic evidence check for whether a specific finding's condition is still violated in draft text.
 */
export function detectDeterministicFindingViolation(params: {
  finding: StructuredReviewFinding;
  draftContent: string;
}): { deterministicChecked: boolean; stillViolated: boolean; evidence: string } {
  const { finding, draftContent } = params;
  const issueLower = finding.issue.toLowerCase();
  const sections = parseDraftIntoSections(draftContent);
  const matchedSection = sections.find(
    (s) =>
      s.id.toLowerCase() === finding.targetSection.toLowerCase() ||
      s.heading.toLowerCase().includes(finding.targetSection.toLowerCase()) ||
      finding.targetSection.toLowerCase().includes(s.heading.toLowerCase())
  );
  const scopeText = matchedSection ? matchedSection.content : draftContent;

  // Pattern 1: "Auth: None" flag when JWT/authentication required
  if (/auth:\s*none/i.test(issueLower) || (/jwt|authentication/i.test(issueLower) && /auth:\s*none/i.test(scopeText))) {
    if (/auth:\s*none/i.test(scopeText)) {
      return {
        deterministicChecked: true,
        stillViolated: true,
        evidence: `Draft still contains "Auth: None" in ${matchedSection?.heading || 'document'}.`,
      };
    }
    if (/\b(?:auth:\s*required|jwt|middleware|authenticate|bearer)\b/i.test(scopeText)) {
      return {
        deterministicChecked: true,
        stillViolated: false,
        evidence: `Authentication requirement verified in ${matchedSection?.heading || 'draft'}.`,
      };
    }
  }

  // Pattern 2: Missing explicit file path or API route cited in issue/proposedFix
  // Only auto-resolve when the finding is strictly about the missing route/file itself —
  // never mark validation, role, authz, or security defects resolved merely because the route string exists.
  const combinedFindingText = `${finding.issue} ${finding.proposedFix}`;
  const isPureMissingPathClaim =
    /\b(?:missing|absent|not\s+(?:present|defined|included|listed)|add\s+(?:a\s+)?(?:new\s+)?(?:endpoint|route|file)|implement\s+(?:the\s+)?missing)\b/i.test(
      finding.issue
    ) &&
    !/\b(?:validat|exist(?:ence)?|stock|auth(?:entication|orization)?|role|admin|permission|hash|bcrypt|argon|protect|secur|sanitiz|redac|expos|rate\s*limit)\b/i.test(
      combinedFindingText
    );
  const paths = combinedFindingText.match(
    /(?:\/api\/[a-zA-Z0-9_\-\/\[\]:]+|[a-zA-Z0-9_\-\/]+\.(?:ts|tsx|js|jsx|prisma))/g
  );
  if (paths && paths.length > 0) {
    const missing = paths.filter((p) => !draftContent.toLowerCase().includes(p.toLowerCase()));
    if (missing.length > 0) {
      return {
        deterministicChecked: true,
        stillViolated: true,
        evidence: `Referenced path/endpoint still absent from draft: ${missing.join(', ')}`,
      };
    }
    if (isPureMissingPathClaim) {
      return {
        deterministicChecked: true,
        stillViolated: false,
        evidence: `Referenced path(s)/endpoint(s) present in draft: ${paths.join(', ')}`,
      };
    }
  }

  return {
    deterministicChecked: false,
    stillViolated: false,
    evidence: 'Requires explicit reviewer verification against revised section.',
  };
}

/**
 * Verifies deterministically whether a finding actually contradicts the current draft rather than
 * being a false positive (e.g. claiming password is unhashed when schema says Hashed, or
 * inventing a nested URL path like PUT /api/cards/:id/column/:columnId already handled by PUT /api/cards/:id).
 */
export function verifyFindingAgainstDraft(params: {
  issue: string;
  proposedFix: string;
  targetSection: string;
  requirementRef: string;
  draftContent: string;
  upstreamArtifacts?: Record<string, string>;
}): { verified: boolean; rejectionReason?: string } {
  const { issue, proposedFix, targetSection, requirementRef, draftContent, upstreamArtifacts = {} } = params;
  const issueLower = issue.toLowerCase();
  const sections = parseDraftIntoSections(draftContent);

  // 1. Reject false-positive "password not hashed / plaintext seed password / sensitive seed data" claims
  const combinedLower = `${issue} ${proposedFix}`.toLowerCase();
  if (
    (/password|credential|sensitive\s+data/i.test(combinedLower) &&
      /(?:not\s+hashed|unhashed|plain\s*text|cleartext|stored\s+as\s+plain|hashing\s+is\s+not\s+implemented|hash\s+passwords|remove\s+sensitive\s+data|exposed\s+in\s+seed)/i.test(
        combinedLower
      ))
  ) {
    if (/seed/i.test(combinedLower) || /seed/i.test(targetSection)) {
      const seedSec = sections.find((s) => /seed/i.test(s.heading));
      const seedBody = seedSec ? seedSec.content : draftContent;
      const passwordVals = Array.from(seedBody.matchAll(/password\s*:\s*["']([^"']+)["']/gi)).map((m) => m[1]);
      const hasRawSecret = /(?:sk_live|sk_test|AIza|-----BEGIN|(?:secret|apiKey|token)\s*:\s*["'](?![*<]|placeholder|redacted|hashed)[a-zA-Z0-9_\-]{8,})/i.test(seedBody);
      if (!hasRawSecret && passwordVals.length > 0 && passwordVals.every((v) => /hash|\$2[aby]\$|bcrypt|argon|placeholder|redacted/i.test(v))) {
        return {
          verified: false,
          rejectionReason: 'False positive: Seed Data already uses hashed password placeholders rather than plaintext credentials.',
        };
      }
    } else if (/password/i.test(issueLower)) {
      const dbSec = sections.find((s) => /database|schema|model/i.test(s.heading));
      const dbBody = dbSec ? dbSec.content : draftContent;
      const pwLines = dbBody
        .split('\n')
        .filter((l) => /\bpassword/i.test(l) && !/hashed_password/i.test(l));
      if (
        pwLines.length > 0 &&
        pwLines.some((l) => /\b(?:hash|hashed|passwordhash|bcrypt|argon2?)\b/i.test(l))
      ) {
        return {
          verified: false,
          rejectionReason: 'False positive: Database Design User model already specifies hashed password storage.',
        };
      }
    }
  }

  // 1b. Reject logically inverted claims demanding prior authentication on public login/register endpoints
  const mentionsAuthEndpoints = /\b(?:user\s+)?auth(?:entication)?\s+endpoints?\b|\/api\/auth\/(?:login|register|signin|signup)/i.test(
    combinedLower
  );
  const demandsPriorAuth = /\b(?:not\s+secured|require\s+auth(?:entication)?|ensure\s+auth\s+endpoints\s+require\s+auth|missing\s+auth(?:entication)?)\b/i.test(
    combinedLower
  );
  const mentionsRealAuthHardening = /\b(?:rate\s*limit|brute\s*force|validat|hash|bcrypt|argon|csrf|captcha|lockout|mfa|2fa|logout|\/me)\b/i.test(
    combinedLower
  );
  if (mentionsAuthEndpoints && demandsPriorAuth && !mentionsRealAuthHardening) {
    return {
      verified: false,
      rejectionReason: 'Contradictory auth claim: public login/registration endpoints cannot require prior JWT authentication before credentials are verified.',
    };
  }

  // 1c. Reject findings that directly contradict upstream requirements.md / plan.md constraints
  const upstreamCombined = Object.values(upstreamArtifacts).join('\n').toLowerCase();
  if (upstreamCombined) {
    const demandsAllEndpointsAuthed =
      /\ball\s+(?:api\s+)?endpoints?\s+(?:should\s+)?require\s+auth|\bapi\s+endpoints?\s+should\s+not\s+be\s+publicly\s+accessible/i.test(
        combinedLower
      );
    const upstreamAllowsAnonymousBrowse =
      /\b(?:browse\s+products?\s+anonymously|anonymous\s+brows|publicly\s+accessible|without\s+auth(?:entication)?\s+(?:for|to)\s+browse)\b/i.test(
        upstreamCombined
      );
    if (
      demandsAllEndpointsAuthed &&
      upstreamAllowsAnonymousBrowse &&
      /auth required:\s*yes/i.test(draftContent)
    ) {
      return {
        verified: false,
        rejectionReason: 'Contradicts upstream requirements: public browsing and login/registration endpoints must remain accessible without prior auth while protected routes enforce JWT.',
      };
    }

    const demandsUnauthenticatedProtectedEndpoint =
      /\bwithout\s+auth(?:entication)?\b/i.test(combinedLower) &&
      /\/api\/(?:cart|checkout|order|admin|profile|account)\b/i.test(combinedLower);
    const upstreamMandatesAuthForActions =
      /\b(?:authenticated\s+users?\s+can\s+add\s+items|must\s+be\s+authenticated\s+to\s+add\s+items|depends\s+on:\s*user\s+authentication)\b/i.test(
        upstreamCombined
      );
    if (demandsUnauthenticatedProtectedEndpoint && upstreamMandatesAuthForActions) {
      return {
        verified: false,
        rejectionReason: 'Contradicts upstream requirements and security invariants: cart/checkout/admin routes must require authentication.',
      };
    }
  }

  // 2. Reject redundant nested URL path demands when existing resource endpoint already covers the payload fields
  const combined = `${issue} ${proposedFix}`;
  const isMissingEndpointClaim = /(?:missing\s+(?:api\s+)?endpoint|add\s+(?:a\s+)?(?:post|put|patch|delete|get)\s+\/api\/)/i.test(combined);
  if (isMissingEndpointClaim) {
    const proposedPathMatch = combined.match(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/api\/[a-zA-Z0-9_\-\/\[\]:]+)/i);
    if (proposedPathMatch) {
      const method = proposedPathMatch[1].toUpperCase();
      const proposedPath = proposedPathMatch[2];
      const segments = proposedPath.split('/').filter(Boolean); // ['api', 'cards', ':id', 'column', ':columnId']
      if (segments.length >= 4) {
        const baseCollection = `/${segments.slice(0, 2).join('/')}`; // '/api/cards'
        const upstreamText = Object.values(upstreamArtifacts).join('\n').toLowerCase();
        const literalPathMandated = upstreamText.includes(proposedPath.toLowerCase());
        if (!literalPathMandated) {
          const apiSec = sections.find((s) => /api\s+endpoint|endpoints/i.test(s.heading));
          const apiText = (apiSec ? apiSec.content : draftContent).replace(/\r\n/g, '\n');
          const escapedBase = baseCollection.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const hasCoveringEndpoint =
            (method === 'POST' && new RegExp(`(?:^|\\s|\\*\\*|-\\s+|\\\`|\\|)${method}\\s+${escapedBase}(?![a-zA-Z0-9_\\/:\\-])`, 'im').test(apiText)) ||
            ((method === 'PUT' || method === 'PATCH') &&
              new RegExp(`(?:^|\\s|\\*\\*|-\\s+|\\\`|\\|)(?:PUT|PATCH)\\s+${escapedBase}/:[a-zA-Z0-9_]+(?![a-zA-Z0-9_\\/:\\-])`, 'im').test(apiText));
          if (hasCoveringEndpoint) {
            const subFieldHint = segments[3]?.replace(/^:/, ''); // 'column' -> 'columnId'
            const hasFieldSupport = !subFieldHint || new RegExp(`\\b${subFieldHint}(?:id)?\\b`, 'i').test(apiText);
            if (hasFieldSupport) {
              return {
                verified: false,
                rejectionReason: `Redundant route style (${method} ${proposedPath}): ${baseCollection} already handles ${subFieldHint || 'payload'} fields in API Endpoints and ${requirementRef || 'upstream specs'} do not mandate this nested URL.`,
              };
            }
          }
        }
      }
    }
  }

  return { verified: true };
}
