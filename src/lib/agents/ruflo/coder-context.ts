/**
 * @file Inflow context assembly helpers for Ruflo stages and targeted `Coder` file synthesis.
 * Reads stage-contract artifacts from the VFS, resolves Blueprint dependencies and AST
 * interfaces, attaches recovery snapshots/staging drafts, and formats user prompt inflows.
 */
import { classifyArchitectureFile } from './architecture-file-policy';
import { classifyBlueprintDependency, parseBlueprintFiles } from './blueprint-graph';
import { sanitizeCoderOutputForFile } from './code-sanitizer';
import { readStagingDraft } from './draft-staging';
import { extractMdSection, parseSpecsRequired } from './markdown-utils';
import { parseTsConfigOptions, resolveModule } from './module-resolver';
import type { PipelineEventCallback } from './pipeline-event-bus';
import { extractDependencyInterfaceAST } from './source-analysis';
import { getStageContract } from './contracts/registry';
import { getTargetLanguagePolicy } from './stage-artifact-map';
import { listVirtualFiles, readVirtualFile, readVirtualFilesBatch } from './vfs';
import { normalizeProjectPath } from './workspace-policy';

export { extractMdSection, parseSpecsRequired } from './markdown-utils';
export {
  VFS_OUTPUT_MAP,
  EXPECTED_FIRST_HEADERS,
  type TargetLanguagePolicy,
  getTargetLanguagePolicy,
  shouldPersistAgentOutput,
} from './stage-artifact-map';
export { validateArchitectOutput } from './architecture-validator';

/**
 * Detects `null`/empty content or synthetic `<!-- Stage: ... in progress... -->` placeholder stubs.
 */
const isInProgressPlaceholder = (content: string | null | undefined): boolean =>
  !content || /^<!--\s*Stage:\s*[\s\S]*?in progress\.\.\.\s*-->$/i.test(content.trim());

/**
 * Loads all input artifacts declared by `agentName`'s stage contract from the VFS
 * and concatenates them into `=== ARTIFACT: <path> ===` blocks.
 *
 * @param conversationId - Active project/conversation identifier.
 * @param agentName - Pipeline stage name whose `inputArtifacts` should be loaded.
 * @returns Concatenated artifact context string, or empty string if none are declared.
 */
export async function buildArtifactContext(
  conversationId: string,
  agentName: string
): Promise<string> {
  let requiredArtifacts: string[] = [];
  try {
    const contract = getStageContract(agentName);
    requiredArtifacts = contract.inputArtifacts.map((i) => i.name);
  } catch {
    return '';
  }

  if (requiredArtifacts.length === 0) return '';

  const batch = await readVirtualFilesBatch(conversationId, requiredArtifacts);
  let context = '';
  const missing: string[] = [];

  for (const artifactPath of requiredArtifacts) {
    const content = batch.get(artifactPath);
    if (content && content.trim()) {
      context += `=== ARTIFACT: ${artifactPath} ===\n${content.trim()}\n=== END ARTIFACT: ${artifactPath} ===\n\n`;
    } else {
      missing.push(artifactPath);
    }
  }

  if (missing.length > 0) {
    console.warn(`[buildArtifactContext] Agent "${agentName}" missing required artifacts: ${missing.join(', ')}`);
  }

  return context.trim();
}

/**
 * Extracts a concise AST summary of exported symbols/interfaces from a dependency file.
 *
 * @param filePath - Workspace path of the dependency file.
 * @param content - Full source code of the dependency file.
 * @returns Summarized interface signature block.
 */
export function extractDependencyInterface(filePath: string, content: string): string {
  return extractDependencyInterfaceAST(filePath, content);
}

/**
 * Structured target relevance descriptor used to scope upstream spec sections
 * (`endpoints`, `entities`, `components`) to the active `Coder` target file.
 */
export interface TargetRelevance {
  targetFile: string;
  ownerModule: string | null;
  dependencyPaths: string[];
  referencedSpecFiles: string[];
  identifiers: string[];
  requirementIds: string[];
}

/**
 * Extracts relevance tokens (file stem, owner module, dependency stems, referenced specs,
 * `FR-*` IDs, and exported/purpose identifiers) from a Blueprint `### File:` section
 * and its pre-extracted dependency AST interface summary.
 */
function buildTargetRelevance(
  fileName: string,
  blueprintSection: string,
  dependencyInterfaces: string,
  referencedSpecFiles: string[]
): TargetRelevance {
  const normFile = normalizeProjectPath(fileName);
  const ownerMatch = blueprintSection.match(/\*\*(?:Owner|Module|Owner Module)\*\*:\s*([^\n]+)/i);
  const ownerModule = ownerMatch ? ownerMatch[1].replace(/[`*]/g, '').trim() : null;

  const parsedFiles = parseBlueprintFiles(blueprintSection);
  const dependencyPaths = parsedFiles[0]?.dependencies ?? [];

  const reqIds = Array.from(
    new Set(blueprintSection.match(/\b(?:FR|AC|Feature)-\d+\b/gi) || [])
  );

  const fileStem = normFile.split('/').pop()?.replace(/\.[^.]+$/, '') || '';
  const depStems = dependencyPaths
    .map((d) => d.split('/').pop()?.replace(/\.[^.]+$/, '') || '')
    .filter((s) => s.length >= 3);
  const ifaceSymbols = Array.from(
    new Set(
      (dependencyInterfaces.match(/\b(?:export\s+(?:async\s+)?(?:function|const|class|interface|type)\s+)?([A-Z][A-Za-z0-9_]{2,}|[a-z][A-Za-z0-9_]{3,})\b/g) || [])
        .map((m) => m.trim().split(/\s+/).pop() || '')
        .filter((t) => t.length >= 3 && !['export', 'const', 'function', 'class', 'interface', 'type', 'string', 'number', 'boolean', 'Promise', 'void', 'return', 'default', 'async'].includes(t))
    )
  ).slice(0, 40);

  const identifiers = Array.from(
    new Set([fileStem, ...depStems, ...ifaceSymbols].filter((id) => id.length >= 3))
  );

  return {
    targetFile: normFile,
    ownerModule,
    dependencyPaths,
    referencedSpecFiles,
    identifiers,
    requirementIds: reqIds,
  };
}

/**
 * Splits a Markdown section into discrete entry blocks (preferring `###`/`####` headings,
 * otherwise bullet-list or blank-line-separated chunks) and filters them by target relevance.
 * Ambiguous or unmatched entries are indexed (never silently dropped) so `Coder` can retrieve
 * them via `read_file` / `memory_read` if needed.
 *
 * @param params - Raw Markdown section text, target relevance metadata, and entry kind.
 * @returns Matched full entries (`selected`) and compact index lines (`index`) for unmatched entries.
 */
export function selectRelevantSpecEntries(params: {
  sectionContent: string;
  target: TargetRelevance;
  entryKind: 'endpoint' | 'entity' | 'component';
}): {
  selected: string[];
  index: string[];
} {
  const { sectionContent, target } = params;
  const trimmed = sectionContent.trim();
  if (!trimmed) return { selected: [], index: [] };

  // Split by ####/### sub-headings when present; otherwise fall back to bullet/paragraph blocks
  const hasSubHeadings = /^#{3,4}\s+/m.test(trimmed);
  const rawBlocks = hasSubHeadings
    ? trimmed.split(/\n(?=###{0,1}\s+)/).map((b) => b.trim()).filter(Boolean)
    : trimmed.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);

  if (rawBlocks.length <= 2 || trimmed.length <= 1600) {
    return { selected: [trimmed], index: [] };
  }

  const needles = [
    target.targetFile.toLowerCase(),
    ...(target.ownerModule ? [target.ownerModule.toLowerCase()] : []),
    ...target.dependencyPaths.map((d) => d.toLowerCase()),
    ...target.requirementIds.map((r) => r.toLowerCase()),
    ...target.identifiers.map((id) => id.toLowerCase()),
  ].filter((n) => n.length >= 3);

  const selected: string[] = [];
  const index: string[] = [];

  for (const block of rawBlocks) {
    const lower = block.toLowerCase();
    const firstLine = block.split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 110);
    const isRelevant = needles.some((needle) => lower.includes(needle));
    if (isRelevant) {
      selected.push(block);
    } else {
      index.push(`- ${firstLine}`);
    }
  }

  // If nothing matched deterministically, retain the compact index and keep first block as anchor
  if (selected.length === 0) {
    return { selected: [], index };
  }

  return { selected, index };
}

/**
 * Formats an existing or partial source file with explicit line numbers.
 * Returns the full source when it fits within `maxChars`; otherwise emits a numbered
 * head/tail window with a clear `[WINDOWED: ...]` marker so the agent never mistakes
 * a partial snapshot for a complete file.
 *
 * @param params - File path, raw content, and max character allowance.
 * @returns Formatted source text and truncation metadata.
 */
export function formatWindowedSource(params: {
  filePath: string;
  content: string;
  maxChars: number;
}): { text: string; windowed: boolean; totalLines: number } {
  const { filePath, content, maxChars } = params;
  const lines = content.split('\n');
  const totalLines = lines.length;

  if (content.length <= maxChars) {
    return { text: content, windowed: false, totalLines };
  }

  const numbered = lines.map((line, i) => `${i + 1}: ${line}`);
  const headBudget = Math.floor(maxChars * 0.65);
  const tailBudget = Math.max(200, maxChars - headBudget - 160);

  const head: string[] = [];
  let headChars = 0;
  for (let i = 0; i < numbered.length; i++) {
    if (headChars + numbered[i].length + 1 > headBudget && head.length > 0) break;
    head.push(numbered[i]);
    headChars += numbered[i].length + 1;
  }

  const tail: string[] = [];
  let tailChars = 0;
  for (let i = numbered.length - 1; i >= head.length; i--) {
    if (tailChars + numbered[i].length + 1 > tailBudget && tail.length > 0) break;
    tail.unshift(numbered[i]);
    tailChars += numbered[i].length + 1;
  }

  const tailStartLine = totalLines - tail.length + 1;
  const marker =
    tail.length > 0 && tailStartLine > head.length + 1
      ? `[WINDOWED: lines 1-${head.length} and ${tailStartLine}-${totalLines} of ${totalLines} for "${filePath}"; retrieve remaining lines with read_file]`
      : `[WINDOWED: lines 1-${head.length} of ${totalLines} for "${filePath}"; retrieve remaining lines with read_file]`;

  const text =
    tail.length > 0
      ? `${head.join('\n')}\n\n${marker}\n\n${tail.join('\n')}`
      : `${head.join('\n')}\n\n${marker}`;

  return { text, windowed: true, totalLines };
}

/**
 * Builds a focused specification context block for a single `### File:` Blueprint section,
 * batch-reading relevant slices of `ui_spec.md`, `backend_spec.md`, `architecture.md`,
 * `plan.md`, and any explicitly referenced spec sections.
 *
 * @param conversationId - Active project/conversation identifier.
 * @param blueprintSection - Raw markdown text of the target `### File:` block.
 * @param dependencyInterfaces - Pre-extracted AST interfaces of local dependencies.
 * @returns Formatted specification and blueprint inflow string.
 */
export async function buildCoderContext(
  conversationId: string,
  blueprintSection: string,
  dependencyInterfaces: string
): Promise<string> {
  const fileMatch = blueprintSection.match(/###\s*File:\s*(.+)/i);
  const fileName = fileMatch ? fileMatch[1].trim().replace(/[*`'"]/g, '').split(/\s*[(\[{]/)[0].trim() : 'unknown';
  let context = `TARGET FILE: ${fileName}\n\n`;

  const specsNeeded = parseSpecsRequired(blueprintSection);
  const relevance = buildTargetRelevance(
    fileName,
    blueprintSection,
    dependencyInterfaces,
    specsNeeded.map((s) => s.file)
  );
  const pathsToBatch = Array.from(
    new Set(['ui_spec.md', 'backend_spec.md', 'architecture.md', 'plan.md', ...specsNeeded.map((s) => s.file)])
  );
  const batch = await readVirtualFilesBatch(conversationId, pathsToBatch);

  const appendFilteredSection = (
    title: string,
    sectionContent: string | null | undefined,
    entryKind: 'endpoint' | 'entity' | 'component',
    sourceFile: string
  ) => {
    if (!sectionContent) return;
    const { selected, index } = selectRelevantSpecEntries({
      sectionContent,
      target: relevance,
      entryKind,
    });
    if (selected.length === 0 && index.length === 0) return;
    const parts: string[] = [];
    if (selected.length > 0) parts.push(selected.join('\n\n'));
    if (index.length > 0) {
      parts.push(
        `Other ${entryKind} entries in ${sourceFile} (retrieve via read_file/memory_read if needed):\n${index.join('\n')}`
      );
    }
    context += `=== ${title} ===\n${parts.join('\n\n')}\n\n`;
  };

  const uiSpec = batch.get('ui_spec.md');
  if (uiSpec) {
    const dsSection = extractMdSection(uiSpec, 'Design System');
    if (dsSection) context += `=== DESIGN SYSTEM ===\n${dsSection}\n\n`;
  }

  const backendSpec = batch.get('backend_spec.md');
  if (backendSpec) {
    appendFilteredSection(
      'API ENDPOINTS',
      extractMdSection(backendSpec, 'API Endpoints'),
      'endpoint',
      'backend_spec.md'
    );
    appendFilteredSection(
      'DATABASE SCHEMA (DO NOT DEVIATE)',
      extractMdSection(backendSpec, 'Database Design'),
      'entity',
      'backend_spec.md'
    );
  }

  if (uiSpec && /\.(jsx|tsx|js|html)$/.test(fileName)) {
    appendFilteredSection(
      'COMPONENT PROP CONTRACTS (USE EXACT PROP NAMES)',
      extractMdSection(uiSpec, 'Components'),
      'component',
      'ui_spec.md'
    );
  }

  const archSpec = batch.get('architecture.md');
  const planSpec = batch.get('plan.md');

  if (planSpec) {
    const projGoal = extractMdSection(planSpec, 'Project Goal');
    const projName = extractMdSection(planSpec, 'Project Name');
    if (projGoal || projName) {
      context += `=== PROJECT IDENTITY & GOAL ===\n${projName ? `${projName}\n` : ''}${projGoal || ''}\n\n`;
    }
  }

  if (archSpec) {
    const techStack = extractMdSection(archSpec, 'Tech Stack');
    if (techStack) {
      context += `=== AUTHORITATIVE TECH STACK & DEPENDENCIES ===\n${techStack}\n\n`;
    }
  }

  if (dependencyInterfaces) context += `=== DEPENDENCY INTERFACES ===\n${dependencyInterfaces}\n\n`;

  if (specsNeeded.length > 0) {
    context += `=== REFERENCED SPECS ===\n`;
    for (const spec of specsNeeded) {
      const fullContent = batch.get(spec.file) || '';
      const section = extractMdSection(fullContent, spec.section);
      const sectionText = section || `[Section "${spec.section}" not found in ${spec.file}]`;
      context += `--- [${spec.file}#${spec.section}] ---\n${sectionText}\n\n`;
    }
  }

  context += `=== IMPLEMENTATION BLUEPRINT — FOLLOW EXACTLY ===\n${blueprintSection}`;
  return context.trim();
}

/**
 * Resolves verified Blueprint section, AST dependency interfaces, DOM host mounts,
 * partial recovery snapshot, and target-language policy for a single Coder file target.
 */
export async function prepareCoderTargetInflow(params: {
  conversationId: string;
  targetFile: string;
  userPromptText: string;
  attempt: number;
  validationError?: string;
  customUserContent?: string;
  isSetupOperation?: boolean;
  onEvent: PipelineEventCallback;
}): Promise<string> {
  const {
    conversationId,
    targetFile,
    userPromptText,
    attempt,
    validationError,
    customUserContent,
    isSetupOperation,
    onEvent,
  } = params;

  const blueprintText = await readVirtualFile(conversationId, 'blueprint.md');
  let targetSection = '';
  let dependencyInterfaces = '';
  const includedDepPaths = new Set<string>();

  if (blueprintText) {
    const parsedSections = parseBlueprintFiles(blueprintText);
    const normalizedTarget = normalizeProjectPath(targetFile).toLowerCase();
    const match = parsedSections.find(
      (s) => normalizeProjectPath(s.file).toLowerCase() === normalizedTarget
    );
    if (match) {
      targetSection = match.rawSection;
      const workspaceFiles = await listVirtualFiles(conversationId);
      const tsConfigContent = (await readVirtualFile(conversationId, 'tsconfig.json')) || '';
      const tsOptions = parseTsConfigOptions(tsConfigContent);
      const allKnownFiles = Array.from(
        new Set([
          ...workspaceFiles.map((f) => normalizeProjectPath(f)),
          ...parsedSections.map((s) => normalizeProjectPath(s.file)),
        ])
      );
      const moduleContext = {
        files: allKnownFiles,
        baseUrl: tsOptions.baseUrl || '.',
        paths: tsOptions.paths || {
          '@/*': ['./src/*', './*'],
          '~/*': ['./src/*', './*'],
        },
      };
      const isHtmlTarget = normalizedTarget.endsWith('.html');

      for (const dep of match.dependencies) {
        if (classifyBlueprintDependency(dep) !== 'LOCAL_FILE') continue;

        const resolvedDependency = resolveModule(targetFile, dep, moduleContext);
        if (!resolvedDependency) {
          throw new Error(
            `Coder preflight failed for "${targetFile}": local dependency "${dep}" could not be resolved from the Blueprint.`
          );
        }

        const depContent = await readVirtualFile(conversationId, resolvedDependency);
        if (isInProgressPlaceholder(depContent)) {
          if (isHtmlTarget) continue;
          throw new Error(
            `Coder preflight failed for "${targetFile}": required dependency "${resolvedDependency}" is not present in the VFS.`
          );
        }

        const normResolved = normalizeProjectPath(resolvedDependency);
        includedDepPaths.add(normResolved.toLowerCase());
        const iface = extractDependencyInterface(normResolved, depContent!);
        dependencyInterfaces += `${normResolved}:\n${iface}\n`;
      }

      // For CSS/JS assets, automatically include referencing HTML entry interfaces (e.g., DOM IDs/classes) even if not listed as an import
      if (!isHtmlTarget && /\.(?:css|scss|js|mjs)$/i.test(normalizedTarget)) {
        for (const htmlSection of parsedSections) {
          const normHtml = normalizeProjectPath(htmlSection.file);
          if (!normHtml.toLowerCase().endsWith('.html')) continue;
          if (includedDepPaths.has(normHtml.toLowerCase())) continue;
          const referencesTarget = htmlSection.dependencies.some(
            (d) => normalizeProjectPath(d).toLowerCase() === normalizedTarget
          );
          if (referencesTarget || normHtml.toLowerCase() === 'index.html') {
            const htmlContent = await readVirtualFile(conversationId, normHtml);
            if (htmlContent && !isInProgressPlaceholder(htmlContent)) {
              includedDepPaths.add(normHtml.toLowerCase());
              const htmlIface = extractDependencyInterface(normHtml, htmlContent);
              dependencyInterfaces += `${normHtml}:\n${htmlIface}\n`;
            }
          }
        }
      }
    }
  }

  // Only config, schema, documentation, or explicit setup files may synthesize without a Blueprint entry
  if (!targetSection) {
    const fileClass = classifyArchitectureFile(normalizeProjectPath(targetFile));
    const isAllowedFallback =
      isSetupOperation === true ||
      fileClass === 'config' ||
      fileClass === 'schema' ||
      fileClass === 'documentation';
    if (!isAllowedFallback) {
      throw new Error(
        `Coder preflight failed for "${targetFile}": implementation file is absent from blueprint.md and no fallback is permitted.`
      );
    }
    const archText = await readVirtualFile(conversationId, 'architecture.md');
    const techStackSummary = archText ? extractMdSection(archText, 'Tech Stack') : '';
    targetSection = `### File: ${targetFile}\n- **Purpose**: Configuration and build manifest for ${targetFile}\n- **Dependencies**: Grounded from Architecture Tech Stack: ${techStackSummary.replace(/\n+/g, ' ').trim() || 'Required project dependencies'}`;
  }

  let coderContext = await buildCoderContext(conversationId, targetSection, dependencyInterfaces);

  // Prefer existing VFS file over SSD staging draft when recovering or patching a target file
  const existingFileInVfs = await readVirtualFile(conversationId, targetFile);
  const hasUsableVfsFile = Boolean(
    existingFileInVfs && !isInProgressPlaceholder(existingFileInVfs) && existingFileInVfs.trim().length > 0
  );
  const stagedDraft = !hasUsableVfsFile
    ? await readStagingDraft(conversationId, targetFile).catch(() => null)
    : null;
  const partialSourceContent = hasUsableVfsFile ? existingFileInVfs : stagedDraft?.content || null;
  const partialSourceBytes = partialSourceContent?.length ?? 0;
  let partialInflowBlock = '';
  // Skip attaching full existing snapshot if repair directives already embed the target snippet
  const repairInstructionsAlreadyHaveTarget = Boolean(
    customUserContent && customUserContent.includes('(TARGET_FILE:')
  );

  if (partialSourceContent && !isInProgressPlaceholder(partialSourceContent) && partialSourceContent.trim().length > 0) {
    const existingClean = sanitizeCoderOutputForFile(partialSourceContent, targetFile);
    const isCompleteValidSource = existingClean.trim().length > 0;

    if (!isCompleteValidSource && partialSourceContent.trim().length > 50) {
      const partialWin = formatWindowedSource({
        filePath: targetFile,
        content: partialSourceContent,
        maxChars: 8000,
      });
      partialInflowBlock = `\n\n=== EXISTING PARTIAL / REPAIR IMPLEMENTATION FOR "${targetFile}" ===\n` +
        `A partial implementation (${partialSourceBytes} bytes, ${partialWin.totalLines} lines) was generated prior to interruption:\n` +
        `\`\`\`\n${partialWin.text}\n\`\`\`\n` +
        `CRITICAL INSTRUCTION: Inspect this existing partial code. Fix any syntax errors (e.g. unclosed functions or braces), complete any missing sections, and output or write the COMPLETE, VALID file. Do NOT start from scratch unless the partial logic is completely invalid.`;
    } else if (isCompleteValidSource && !repairInstructionsAlreadyHaveTarget) {
      const targetWin = formatWindowedSource({
        filePath: targetFile,
        content: existingClean,
        maxChars: 24000,
      });
      coderContext +=
        `\n\n=== EXISTING TARGET FILE: ${targetFile} ===\n` +
        `${targetWin.text}` +
        `\n=== END EXISTING TARGET FILE ===\n`;
    }
  }

  const inflowDesc = partialInflowBlock
    ? `Blueprint + dependencies + Inflow Partial Attempt (${partialSourceBytes} bytes)`
    : `Blueprint section + tech stack dependencies (${coderContext.length.toLocaleString()} chars)`;

  onEvent({
    type: 'AGENT_LOG',
    agent: 'Coder',
    message: `📥 Inflow Context for ${targetFile}: ${inflowDesc}`,
  });

  const retryPrefix =
    attempt > 1
      ? `[RETRY ${attempt}/3] Your previous implementation of ${targetFile} had errors:\n${
          validationError || 'Fix all syntax, import, and logic errors.'
        }\nPlease fix these issues and output the complete, corrected code.\n\n`
      : '';

  const langPolicy = getTargetLanguagePolicy(targetFile);
  const langPolicyBlock =
    `### Target Language Policy (${langPolicy.language.toUpperCase()})\n` +
    langPolicy.rules.map((r) => `- ${r}`).join('\n');

  return (
    `${retryPrefix}TARGET FILE TO IMPLEMENT: ${targetFile}\n` +
    `Output ONLY the complete raw source code for "${targetFile}". Do NOT output markdown code fences or headers.\n\n` +
    `${langPolicyBlock}\n\n` +
    `${coderContext}${partialInflowBlock}\n\n` +
    `=== ORIGINAL USER REQUEST ===\nOriginal Request:\n"${userPromptText}"` +
    `${customUserContent ? `\n\n=== ADDITIONAL DIRECTIVES ===\n${customUserContent}` : ''}`
  );
}

/**
 * Assembles the standard user-turn prompt body for non-Coder specification/audit stages,
 * prepending retry diagnostics when `attempt > 1`.
 *
 * @param params - Upstream artifact context, custom repair directives, user prompt, attempt count, and validation error.
 * @returns Composed user message content.
 */
export function composeAgentUserContent(params: {
  upstreamContext: string;
  customUserContent?: string;
  userPromptText: string;
  attempt: number;
  validationError?: string;
}): string {
  const { upstreamContext, customUserContent, userPromptText, attempt, validationError } = params;

  const retryPrefix =
    attempt > 1
      ? `[RETRY ${attempt}/3] Your previous output failed verification. Error: ${
          validationError || 'Ensure ALL required section headers are present.'
        }.\n\n`
      : '';

  const parts: string[] = [];

  if (upstreamContext.trim()) {
    parts.push(`Upstream Specification Context:\n${upstreamContext.trim()}`);
  }

  if (customUserContent?.trim()) {
    parts.push(customUserContent.trim());
  }

  parts.push(`Original Request:\n"${userPromptText}"`);

  return retryPrefix + parts.join('\n\n');
}
