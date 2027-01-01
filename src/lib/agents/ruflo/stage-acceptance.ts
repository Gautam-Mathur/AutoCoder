/**
 * @fileoverview Stage candidate acceptance engine validating structural Markdown/JSON
 * contracts, cross-stage specification consistency, authorized blueprint/manifest scope,
 * deterministic SecurityGate parity, and semi-structured semantic acceptance criteria.
 */

import {
  validateArchitectureArtifact,
  extractProjectContract,
  validateProjectContract,
} from './spec-contract';
import { parseArchitecture, parseCanonicalArchitecture } from './architecture-parser';
import {
  countHeading,
  extractRequiredSection,
} from './contracts/markdown-sections';
import {
  computeAuthorizedFileSet,
  validateWorkspaceManifest as validateManifestPolicy,
  normalizeProjectPath,
  isControlPlaneArtifact,
  AuthorizedFileSet,
} from './workspace-policy';
import { parseBlueprintFiles, validateBlueprintGraph } from './blueprint-graph';

import { parseTesterOutput } from './contracts/schemas/tester';
import { parseSecurityOutput } from './contracts/schemas/security';
import { parseReviewerOutput } from './contracts/schemas/reviewer';
import { parseDebuggerOutput } from './contracts/schemas/debugger';
import { WorkspaceManifest } from './contracts/schemas/coder';
import {
  evaluateSemanticAcceptance,
  normalizeMarkdownSectionAliases,
  type SemanticAcceptanceResult,
} from './contracts/semi-structured';
import { validateSecurityGate } from './security-gate';
import * as parse5 from 'parse5';

export { extractRequiredSection };
export type { SemanticAcceptanceResult };

/**
 * Generated candidate artifact submitted to `validateStageCandidate` for acceptance checking.
 */
export interface StageCandidate {
  stage: string;
  executionId: string;
  attempt: number;
  content: string;
  contentHash: string;
  generatedAt: Date;
}

/**
 * Structured acceptance verdict including errors, non-blocking warnings, and semantic evaluation.
 */
export interface AcceptanceResult<T = unknown> {
  accepted: boolean;
  artifact?: T;
  errors: string[];
  warnings: string[];
  semantic?: SemanticAcceptanceResult;
}

/**
 * Full validation context containing the candidate, upstream specs, and live workspace evidence.
 */
export interface StageAcceptanceContext {
  conversationId: string;
  pipelineRunId: string;
  candidate: StageCandidate;
  upstreamContext?: Record<string, string>;
  evidence?: {
    workspaceFiles?: Map<string, string> | Record<string, string>;
    verificationRun?: any;
    currentWorkspaceHash?: string;
    authorized?: AuthorizedFileSet;
  };
}

/**
 * Validates Queen's `plan.md` sections, scope heading, and optional FR/assumptions/out-of-scope blocks.
 */
function validateQueen(content: string): AcceptanceResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const requiredHeadings = [
    'Project Name',
    'Project Goal',
    'Technical Constraints',
    'Risks',
  ];

  for (const s of requiredHeadings) {
    const count = countHeading(content, `### ${s}`);
    if (count === 0) {
      errors.push(`Queen Contract Error: Missing required section "### ${s}".`);
    } else if (count > 1) {
      errors.push(`Queen Contract Error: Duplicate section "### ${s}".`);
    }
  }

  // Support both new Operational Scope and legacy MVP Scope for full backwards compatibility
  const hasOperationalScope = countHeading(content, '### Operational Scope') > 0;
  const hasMvpScope = countHeading(content, '### MVP Scope') > 0;
  if (!hasOperationalScope && !hasMvpScope) {
    errors.push('Queen Contract Error: Missing required scope section ("### Operational Scope" or "### MVP Scope").');
  }

  // Workstream A.3: Validate Functional Requirements IDs and Assumptions/Out of Scope when present
  if (countHeading(content, '### Functional Requirements') > 0) {
    const frSection = extractRequiredSection(content, 'Functional Requirements');
    if (!frSection || frSection.trim().length === 0) {
      errors.push('Queen Contract Error: "### Functional Requirements" section is empty.');
    } else if (!/FR-\d+/i.test(frSection)) {
      warnings.push('Queen Functional Requirements should prefer stable IDs (e.g. FR-001).');
    }
  }

  if (countHeading(content, '### Assumptions and Open Decisions') > 0) {
    const assumptions = extractRequiredSection(content, 'Assumptions and Open Decisions');
    if (!assumptions || assumptions.trim().length === 0) {
      errors.push('Queen Contract Error: "### Assumptions and Open Decisions" section is empty.');
    }
  }

  if (countHeading(content, '### Out of Scope') > 0) {
    const outOfScope = extractRequiredSection(content, 'Out of Scope');
    if (!outOfScope || outOfScope.trim().length === 0) {
      errors.push('Queen Contract Error: "### Out of Scope" section is empty.');
    }
  }

  if (errors.length > 0) {
    return { accepted: false, errors, warnings };
  }

  const projectName = extractRequiredSection(content, 'Project Name');
  const projectGoal = extractRequiredSection(content, 'Project Goal');
  const scope = hasOperationalScope
    ? extractRequiredSection(content, 'Operational Scope')
    : extractRequiredSection(content, 'MVP Scope');
  const constraints = extractRequiredSection(content, 'Technical Constraints');
  const risks = extractRequiredSection(content, 'Risks');

  if (!projectName) errors.push('Queen Project Name section is empty.');
  if (!projectGoal) errors.push('Queen Project Goal section is empty.');
  if (!scope) errors.push('Queen Scope section is empty.');
  if (!constraints) errors.push('Queen Technical Constraints section is empty.');
  if (!risks) errors.push('Queen Risks section is empty.');

  return { accepted: errors.length === 0, errors, warnings };
}

/**
 * Validates Planner's `requirements.md` required sections (`Features`, `Functional Requirements`, `Acceptance Criteria`).
 */
function validatePlanner(content: string): AcceptanceResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const requiredHeadings = [
    'Features',
    'Functional Requirements',
    'Acceptance Criteria',
  ];

  for (const s of requiredHeadings) {
    const count = countHeading(content, `### ${s}`);
    if (count === 0) {
      errors.push(`Planner Contract Error: Missing required section "### ${s}".`);
    } else if (count > 1) {
      errors.push(`Planner Contract Error: Duplicate section "### ${s}".`);
    }
  }

  if (errors.length > 0) {
    return { accepted: false, errors, warnings };
  }

  const features = extractRequiredSection(content, 'Features');
  const funcReqs = extractRequiredSection(content, 'Functional Requirements');
  const criteria = extractRequiredSection(content, 'Acceptance Criteria');

  if (!features) errors.push('Planner Features section is empty.');
  if (!funcReqs) errors.push('Planner Functional Requirements section is empty.');
  if (!criteria) errors.push('Planner Acceptance Criteria section is empty.');

  return { accepted: errors.length === 0, errors, warnings };
}


/**
 * Validates Architect's `architecture.md` structure, tech stack fields, and compatibility
 * with upstream `plan.md` and `requirements.md`.
 */
function validateArchitect(content: string, ctx?: StageAcceptanceContext): AcceptanceResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const archResult = validateArchitectureArtifact(content);
  if (!archResult.valid) {
    errors.push(...archResult.errors);
  }
  if (archResult.warnings.length > 0) {
    warnings.push(...archResult.warnings);
  }

  const techStack = extractRequiredSection(content, 'Tech Stack');
  if (techStack && !/(Frontend|Backend|Database|ORM)/i.test(techStack)) {
    errors.push('Architect Tech Stack section must define Frontend, Backend, Database, and ORM.');
  }

  // In-Stage Contract Check: Validate candidate architecture against upstream requirements
  if (ctx?.upstreamContext?.['requirements.md']) {
    const reqContent = ctx.upstreamContext['requirements.md'];
    const planContent = ctx.upstreamContext['plan.md'] || '';

    const tempContract = extractProjectContract({
      'plan.md': planContent,
      'requirements.md': reqContent,
      'architecture.md': content,
    });

    const validation = validateProjectContract(tempContract);
    if (!validation.valid) {
      for (const err of validation.errors) {
        errors.push(`Architect Specification Contradiction: ${err}`);
      }
    }
  }

  return { accepted: errors.length === 0, errors, warnings };
}

/**
 * Validates System's `backend_spec.md`, checking either `"### No Backend Required"` or
 * Database/Seed/Endpoint sections plus endpoint path alignment and cross-spec consistency.
 */
function validateSystem(content: string, ctx?: StageAcceptanceContext): AcceptanceResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const isNoBackend = content.includes('### No Backend Required');

  if (isNoBackend) {
    if (!/No backend, database, or API endpoints are needed/i.test(content) && !/frontend-only/i.test(content)) {
      warnings.push('No Backend Required section is brief.');
    }
    // DO NOT RETURN EARLY! Proceed to validate consistency against upstream context!
  } else {
    const requiredHeadings = ['Database Design', 'Seed Data', 'API Endpoints'];
    for (const s of requiredHeadings) {
      const count = countHeading(content, `### ${s}`);
      if (count === 0) {
        errors.push(`System Contract Error: Missing required section "### ${s}".`);
      } else if (count > 1) {
        errors.push(`System Contract Error: Duplicate section "### ${s}".`);
      }
    }

    if (errors.length > 0) {
      return { accepted: false, errors, warnings };
    }

    const dbDesign = extractRequiredSection(content, 'Database Design');
    const apiEndpoints = extractRequiredSection(content, 'API Endpoints');

    if (!dbDesign) errors.push('System Database Design section is empty.');
    if (!apiEndpoints) errors.push('System API Endpoints section is empty.');

    // Validate API Endpoint file paths against Architecture project files
    if (ctx?.upstreamContext?.['architecture.md']) {
      const parsedArch = parseArchitecture(ctx.upstreamContext['architecture.md']);
      if (parsedArch.projectFiles.length > 0) {
        const archFilesLower = new Set(parsedArch.projectFiles.map((f) => f.toLowerCase()));
        const endpointPathTokens = apiEndpoints.match(/\b(?:src|app|pages|server|api)\/[\/\w\-\[\].]+\.(?:tsx|ts|jsx|js)\b/gi) || [];
        for (const token of endpointPathTokens) {
          const norm = normalizeProjectPath(token).toLowerCase();
          if (!archFilesLower.has(norm)) {
            errors.push(`System Contract Error: API endpoint path "${token}" is absent from architecture project files.`);
          }
        }
      }
    }
  }

  // Pre-acceptance Specification Consistency Checks
  if (ctx?.upstreamContext) {
    const planMd = ctx.upstreamContext['plan.md'] || '';
    const reqsMd = ctx.upstreamContext['requirements.md'] || '';
    const archMd = ctx.upstreamContext['architecture.md'] || '';

    if (planMd && reqsMd && archMd) {
      const extractedContract = extractProjectContract({
        'plan.md': planMd,
        'requirements.md': reqsMd,
        'architecture.md': archMd,
        'backend_spec.md': content,
      });

      const contractValidation = validateProjectContract(extractedContract);
      if (!contractValidation.valid) {
        for (const err of contractValidation.errors) {
          errors.push(`Specification Contradiction: ${err}`);
        }
      }
      if (contractValidation.warnings && contractValidation.warnings.length > 0) {
        warnings.push(...contractValidation.warnings);
      }
    }
  }

  return { accepted: errors.length === 0, errors, warnings };
}

/**
 * Validates Designer's `ui_spec.md` sections and verifies traceability of Planner
 * Feature/FR IDs (exempting pure backend requirements).
 */
function validateDesigner(content: string, ctx?: StageAcceptanceContext): AcceptanceResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const requiredHeadings = [
    'Design System',
    'Pages',
    'Components',
    'Global Feedback',
  ];

  for (const s of requiredHeadings) {
    const count = countHeading(content, `### ${s}`);
    if (count === 0) {
      errors.push(`Designer Contract Error: Missing required section "### ${s}".`);
    } else if (count > 1) {
      errors.push(`Designer Contract Error: Duplicate section "### ${s}".`);
    }
  }

  if (errors.length > 0) {
    return { accepted: false, errors, warnings };
  }

  const designSystem = extractRequiredSection(content, 'Design System');
  const pages = extractRequiredSection(content, 'Pages');
  const components = extractRequiredSection(content, 'Components');
  const globalFeedback = extractRequiredSection(content, 'Global Feedback');

  if (!designSystem) errors.push('Designer Design System section is empty.');
  if (!pages) errors.push('Designer Pages section is empty.');
  if (!components) errors.push('Designer Components section is empty.');
  if (!globalFeedback) errors.push('Designer Global Feedback section is empty.');

  // Check Feature-NNN / FR-NNN traceability from Planner (allowing explicit Non-UI exemptions)
  if (ctx?.upstreamContext?.['requirements.md']) {
    const reqContent = ctx.upstreamContext['requirements.md'];
    const declaredFeatures = Array.from(new Set(reqContent.match(/\b(?:Feature|FR)-\d{1,4}\b/g) || []));
    const nonUiSection =
      countHeading(content, '### Non-UI Requirements') > 0
        ? extractRequiredSection(content, 'Non-UI Requirements') || ''
        : '';

    const reqLines = reqContent.split('\n');
    const isPureBackendRequirement = (fid: string): boolean => {
      const matchingLines = reqLines.filter((l) => l.includes(fid));
      if (matchingLines.length === 0) return false;
      const lineText = matchingLines.join(' ');
      const hasBackendSignal =
        /\b(?:bcrypt|argon2?|password\s+hash|jwt\s+(?:secret|signing|expiry)|rate[- ]?limit|sql\s+index|foreign\s+key|database\s+migration|prisma\s+schema|cors\s+header|http[- ]only\s+cookie|helmet|csrf\s+token)\b/i.test(
          lineText
        );
      const hasUiSignal =
        /\b(?:ui|page|screen|button|form|modal|input|display|view|click|toast|table|chart|layout|component|redirect)\b/i.test(
          lineText
        );
      return hasBackendSignal && !hasUiSignal;
    };

    const designerText = `${pages}\n${components}\n${nonUiSection}`;
    for (const fid of declaredFeatures) {
      const numMatch = fid.match(/\d+/);
      const num = numMatch ? numMatch[0] : '';
      const altFid = fid.startsWith('Feature-') ? `FR-${num}` : `Feature-${num}`;
      if (!designerText.includes(fid) && !designerText.includes(altFid)) {
        if (isPureBackendRequirement(fid)) {
          warnings.push(
            `Designer Traceability Note: Backend-only requirement "${fid}" omitted from Pages/Components (prefer listing under "### Non-UI Requirements").`
          );
          continue;
        }
        errors.push(
          `Designer Contract Error: Feature ID "${fid}" declared in requirements.md is missing from Designer pages/components (or ### Non-UI Requirements).`
        );
      }
    }
  }

  return { accepted: errors.length === 0, errors, warnings };
}

/**
 * Validates Blueprinter's `blueprint.md` against upstream `architecture.md` authorized
 * files and dependency graph acyclicity/completeness.
 */
function validateBlueprinter(content: string, ctx?: StageAcceptanceContext): AcceptanceResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const archContent = ctx?.upstreamContext?.['architecture.md'];
  if (!archContent) {
    errors.push('Blueprinter Contract Error: Missing upstream "architecture.md" artifact context for validation.');
    return { accepted: false, errors, warnings };
  }

  const { authorizedFileSet, errors: authErrors } = computeAuthorizedFileSet(archContent, content);
  if (!authorizedFileSet || authErrors.length > 0) {
    errors.push(...authErrors);
    return { accepted: false, errors, warnings };
  }

  const blueprintSections = parseBlueprintFiles(content);
  const extractedContract = extractProjectContract({
    'plan.md': ctx?.upstreamContext?.['plan.md'] || '',
    'requirements.md': ctx?.upstreamContext?.['requirements.md'] || '',
    'architecture.md': archContent,
    'backend_spec.md': ctx?.upstreamContext?.['backend_spec.md'] || '',
    'ui_spec.md': ctx?.upstreamContext?.['ui_spec.md'] || '',
  });
  const graphVal = validateBlueprintGraph(blueprintSections, undefined, extractedContract);
  if (graphVal.warnings.length > 0) {
    warnings.push(...graphVal.warnings);
  }
  if (!graphVal.valid) {
    for (const err of graphVal.errors) {
      errors.push(`Blueprinter Dependency Graph Error: ${err}`);
    }
    return { accepted: false, errors, warnings };
  }

  return { accepted: true, errors: [], warnings };
}

/**
 * Validates Coder's JSON `WorkspaceManifest` output and enforces workspace policy against authorized files.
 */
function validateCoder(content: string, ctx?: StageAcceptanceContext): AcceptanceResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  let manifest: WorkspaceManifest;
  try {
    manifest = JSON.parse(content);
    if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.files)) {
      errors.push('Coder candidate output is not a valid WorkspaceManifest JSON object.');
      return { accepted: false, errors, warnings };
    }
  } catch (e: any) {
    errors.push(`Coder candidate output is not a valid WorkspaceManifest JSON: ${e.message}`);
    return { accepted: false, errors, warnings };
  }

  if (ctx?.evidence?.authorized && ctx.evidence.workspaceFiles) {
    const valRes = validateManifestPolicy({
      manifest,
      workspaceFiles: ctx.evidence.workspaceFiles,
      authorized: ctx.evidence.authorized,
    });
    if (!valRes.valid) {
      errors.push(...valRes.errors);
    }
  }

  return { accepted: errors.length === 0, errors, warnings };
}

/**
 * Validates Tester's structured report format and workspace hash freshness (accepting
 * FAIL/INCOMPLETE reports with warnings so repair routing can proceed).
 */
function validateTester(content: string, ctx?: StageAcceptanceContext): AcceptanceResult {
  const { output, errors } = parseTesterOutput(content);
  if (!output || errors.length > 0) {
    return { accepted: false, errors, warnings: [] };
  }

  const extraErrors: string[] = [];
  const warnings: string[] = [];

  if (output.result === 'FAIL') {
    warnings.push(
      'Tester report artifact accepted for repair routing only. Verification outcome is FAIL; ACCEPTED does not mean PASS.'
    );
  }

  if (output.result === 'INCOMPLETE') {
    warnings.push(
      'Tester report artifact accepted for diagnostic routing only. Verification is INCOMPLETE and must not be treated as PASS.'
    );
  }

  if (ctx?.evidence?.currentWorkspaceHash && output.workspaceHash !== ctx.evidence.currentWorkspaceHash) {
    extraErrors.push(
      `Tester Contract Error: Stale workspace hash in test report. Expected "${ctx.evidence.currentWorkspaceHash}", got "${output.workspaceHash}".`
    );
  }

  return { accepted: extraErrors.length === 0, errors: extraErrors, warnings };
}

/**
 * Validates Debugger's repair report schema and blocks patches targeting control-plane artifacts.
 */
function validateDebugger(content: string, ctx?: StageAcceptanceContext): AcceptanceResult {
  const { output, errors } = parseDebuggerOutput(content);
  if (!output || errors.length > 0) {
    return { accepted: false, errors, warnings: [] };
  }

  const extraErrors: string[] = [];
  const warnings: string[] = [
    'Debugger report accepted as repair documentation only. Test success is determined exclusively by a fresh deterministic Tester VerificationRun.',
  ];

  // Check if patches mention any control plane artifacts
  if (output.patchesApplied) {
    for (const line of output.patchesApplied.split('\n')) {
      const targetMatch = line.match(/(?:^[-*]\s*`([^`]+)`|(?:File|Target|Patched|Modified)\s*:\s*`?([^\s`]+)`?)/i);
      const filePath = targetMatch ? (targetMatch[1] || targetMatch[2]) : null;
      if (filePath) {
        const norm = normalizeProjectPath(filePath);
        if (isControlPlaneArtifact(norm)) {
          extraErrors.push(`Debugger Contract Error: Debugger patch targets control plane artifact "${norm}".`);
        }
      }
    }
  }

  return { accepted: extraErrors.length === 0, errors: extraErrors, warnings };
}

/**
 * Parses HTML files in the workspace via `parse5` to collect external non-localhost
 * `<script src>` and `<link href>` URLs for Security parity verification.
 */
function extractExternalResourceUrls(workspaceFiles: Record<string, string>): string[] {
  const urls: string[] = [];
  const isExternal = (u: string) =>
    /^(?:https?:)?\/\//i.test(u) && !/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/i.test(u);

  for (const [filePath, fileContent] of Object.entries(workspaceFiles)) {
    if (/\.(html|htm)$/i.test(filePath)) {
      try {
        const ast = parse5.parse(fileContent);
        const walk = (node: any) => {
          if (node.tagName && Array.isArray(node.attrs)) {
            const tag = node.tagName.toLowerCase();
            if (tag === 'script' || tag === 'link') {
              const attrName = tag === 'script' ? 'src' : 'href';
              const attr = node.attrs.find((a: any) => a.name?.toLowerCase() === attrName);
              const val = attr?.value?.trim() || '';
              if (val && isExternal(val)) {
                urls.push(val);
              }
            }
          }
          if (Array.isArray(node.childNodes)) {
            for (const child of node.childNodes) walk(child);
          }
        };
        walk(ast);
      } catch {}
    }
  }
  return [...new Set(urls)];
}

/**
 * Validates Security's report schema, workspace hash freshness, and parity with
 * deterministic `validateSecurityGate` findings, external URLs, and cited files.
 */
function validateSecurity(content: string, ctx?: StageAcceptanceContext): AcceptanceResult {
  const { output, errors } = parseSecurityOutput(content);
  if (!output || errors.length > 0) {
    return { accepted: false, errors, warnings: [] };
  }

  const extraErrors: string[] = [];

  if (ctx?.evidence?.currentWorkspaceHash && output.workspaceHash !== ctx.evidence.currentWorkspaceHash) {
    extraErrors.push(
      `Security Contract Error: Stale workspace hash in security report. Expected "${ctx.evidence.currentWorkspaceHash}", got "${output.workspaceHash}".`
    );
  }

  // Deterministic evidence cross-check whenever workspace source files are supplied
  if (ctx?.evidence?.workspaceFiles) {
    const rawFiles = ctx.evidence.workspaceFiles;
    const vfsMap: Record<string, string> = {};
    const entries = rawFiles instanceof Map ? Array.from(rawFiles.entries()) : Object.entries(rawFiles);
    for (const [rawPath, fileContent] of entries) {
      const cleanPath = normalizeProjectPath(rawPath);
      if (!isControlPlaneArtifact(cleanPath)) {
        vfsMap[cleanPath] = fileContent || '';
      }
    }

    const gateRes = validateSecurityGate(vfsMap);
    if (gateRes.blocking.length > 0) {
      if (output.status === 'SECURE' || output.status === 'SECURE_WITH_WARNINGS') {
        extraErrors.push(
          `Security Evidence Error: Report claims "${output.status}", but deterministic workspace scan detected ${gateRes.blocking.length} blocking issue(s): ${gateRes.blocking
            .slice(0, 3)
            .map((b) => `${b.ruleId} in ${b.file}:${b.line}`)
            .join('; ')}.`
        );
      }
      if (output.securityScore >= 80) {
        extraErrors.push(
          `Security Evidence Error: Security score (${output.securityScore}) must be below 80 when deterministic blocking security findings exist.`
        );
      }

      const hasDomFinding = gateRes.blocking.some((b) => b.ruleId === 'UNGUARDED_DOM_DEREFERENCE');
      if (
        hasDomFinding &&
        /\b(?:all\s+dom\s+(?:elements?|queries?|references?)\s+(?:are|were)\s+(?:properly\s+)?(?:null[- ]?checked|guarded)|no\s+unguarded\s+dom\s+dereferences?)\b/i.test(
          content
        )
      ) {
        extraErrors.push(
          'Security Evidence Error: Report falsely claims all DOM dereferences are guarded despite deterministic UNGUARDED_DOM_DEREFERENCE finding(s).'
        );
      }
    }

    const externalUrls = extractExternalResourceUrls(vfsMap);
    if (
      externalUrls.length > 0 &&
      /\b(?:no|zero|without)\s+(?:external|third[- ]party)\s+(?:dependencies|scripts?|resources?|libraries|cdns?)\b/i.test(
        content
      )
    ) {
      extraErrors.push(
        `Security Evidence Error: Report claims no external dependencies/resources, but workspace HTML references: ${externalUrls
          .slice(0, 3)
          .join(', ')}.`
      );
    }

    if (Object.keys(vfsMap).length > 0 && output.vulnerabilities) {
      const vfsLowerSet = new Set(Object.keys(vfsMap).map((k) => k.toLowerCase()));
      const citedFiles = output.vulnerabilities.matchAll(/^\s*[-*]\s*File\s*:\s*`?([^\s`\n]+)`?/gim);
      for (const match of citedFiles) {
        const cited = normalizeProjectPath(match[1]);
        if (cited && cited !== 'N/A' && cited.includes('.') && !vfsLowerSet.has(cited.toLowerCase())) {
          extraErrors.push(
            `Security Evidence Error: Vulnerabilities Found cites non-existent workspace file "${cited}".`
          );
        }
      }
    }
  }

  return { accepted: extraErrors.length === 0, errors: extraErrors, warnings: [] };
}

/**
 * Validates Reviewer's report schema and workspace hash, emitting remediation warnings
 * when quality score or conformance flags fall below release thresholds.
 */
function validateReviewer(content: string, ctx?: StageAcceptanceContext): AcceptanceResult {
  const { output, errors } = parseReviewerOutput(content);
  if (!output || errors.length > 0) {
    return { accepted: false, errors, warnings: [] };
  }

  const extraErrors: string[] = [];
  const warnings: string[] = [];

  if (output.qualityScore < 80) {
    warnings.push(
      `Reviewer report accepted for remediation routing only: Quality score (${output.qualityScore}) is below release threshold 80.`
    );
  }
  if (!output.architecturalConformance) {
    warnings.push(
      'Reviewer report accepted for remediation routing only: Architectural conformance is FAIL.'
    );
  }
  if (!output.requirementCoverage) {
    warnings.push(
      'Reviewer report accepted for remediation routing only: Requirement coverage is FAIL.'
    );
  }

  if (ctx?.evidence?.currentWorkspaceHash && output.workspaceHash !== ctx.evidence.currentWorkspaceHash) {
    extraErrors.push(
      `Reviewer Contract Error: Stale workspace hash in reviewer report. Expected "${ctx.evidence.currentWorkspaceHash}", got "${output.workspaceHash}".`
    );
  }

  return { accepted: extraErrors.length === 0, errors: extraErrors, warnings };
}

/**
 * Entry point for stage acceptance validation. Normalizes section aliases, dispatches
 * to the stage-specific validator, and attaches semi-structured semantic acceptance metadata.
 */
export async function validateStageCandidate(
  ctx: StageAcceptanceContext
): Promise<AcceptanceResult> {
  const rawContent = ctx.candidate.content.trim();

  if (!rawContent) {
    const emptyErrors = [`Candidate content for stage '${ctx.candidate.stage}' is empty.`];
    return {
      accepted: false,
      errors: emptyErrors,
      warnings: [],
      semantic: evaluateSemanticAcceptance({
        stageName: ctx.candidate.stage,
        content: rawContent,
        accepted: false,
        errors: emptyErrors,
        warnings: [],
      }),
    };
  }

  const content = normalizeMarkdownSectionAliases(ctx.candidate.stage, rawContent);

  let result: AcceptanceResult;
  switch (ctx.candidate.stage) {
    case 'Queen':
      result = validateQueen(content);
      break;
    case 'Planner':
      result = validatePlanner(content);
      break;
    case 'Architect':
      result = validateArchitect(content, ctx);
      break;
    case 'System':
      result = validateSystem(content, ctx);
      break;
    case 'Designer':
      result = validateDesigner(content, ctx);
      break;
    case 'Blueprinter':
      result = validateBlueprinter(content, ctx);
      break;
    case 'Coder':
      result = validateCoder(content, ctx);
      break;
    case 'Tester':
      result = validateTester(content, ctx);
      break;
    case 'Debugger':
      result = validateDebugger(content, ctx);
      break;
    case 'Security':
      result = validateSecurity(content, ctx);
      break;
    case 'Reviewer':
      result = validateReviewer(content, ctx);
      break;
    default:
      result = { accepted: true, errors: [], warnings: [] };
      break;
  }

  return {
    ...result,
    semantic: evaluateSemanticAcceptance({
      stageName: ctx.candidate.stage,
      content,
      accepted: result.accepted,
      errors: result.errors,
      warnings: result.warnings,
    }),
  };
}
