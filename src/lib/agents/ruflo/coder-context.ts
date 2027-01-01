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
  const pathsToBatch = Array.from(
    new Set(['ui_spec.md', 'backend_spec.md', 'architecture.md', 'plan.md', ...specsNeeded.map((s) => s.file)])
  );
  const batch = await readVirtualFilesBatch(conversationId, pathsToBatch);

  const uiSpec = batch.get('ui_spec.md');
  if (uiSpec) {
    const dsSection = extractMdSection(uiSpec, 'Design System');
    if (dsSection) context += `=== DESIGN SYSTEM ===\n${dsSection}\n\n`;
  }

  const backendSpec = batch.get('backend_spec.md');
  if (backendSpec) {
    const apiSection = extractMdSection(backendSpec, 'API Endpoints');
    if (apiSection) context += `=== API ENDPOINTS ===\n${apiSection}\n\n`;
    const dbSection = extractMdSection(backendSpec, 'Database Design');
    if (dbSection) context += `=== DATABASE SCHEMA (DO NOT DEVIATE) ===\n${dbSection}\n\n`;
  }

  if (uiSpec && /\.(jsx|tsx|js|html)$/.test(fileName)) {
    const compSection = extractMdSection(uiSpec, 'Components');
    if (compSection) context += `=== COMPONENT PROP CONTRACTS (USE EXACT PROP NAMES) ===\n${compSection}\n\n`;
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
      partialInflowBlock = `\n\n=== EXISTING PARTIAL / REPAIR IMPLEMENTATION FOR "${targetFile}" ===\n` +
        `A partial implementation (${partialSourceBytes} bytes) was generated prior to interruption:\n` +
        `\`\`\`\n${partialSourceContent.slice(0, 8000)}\n\`\`\`\n` +
        `CRITICAL INSTRUCTION: Inspect this existing partial code. Fix any syntax errors (e.g. unclosed functions or braces), complete any missing sections, and output or write the COMPLETE, VALID file. Do NOT start from scratch unless the partial logic is completely invalid.`;
    } else if (isCompleteValidSource && !repairInstructionsAlreadyHaveTarget) {
      const targetSnapshot = existingClean.slice(0, 24000);
      const wasTruncated = existingClean.length > targetSnapshot.length;
      coderContext +=
        `\n\n=== EXISTING TARGET FILE: ${targetFile} ===\n` +
        `${targetSnapshot}` +
        (wasTruncated ? '\n[Existing target snapshot truncated at 24,000 characters.]' : '') +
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
