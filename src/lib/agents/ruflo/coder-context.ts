import { getStageContract } from './contracts/registry';
import { extractDependencyInterfaceAST } from './source-analysis';
import { readVirtualFilesBatch } from './vfs';
import { extractMdSection, parseSpecsRequired } from './markdown-utils';

export { extractMdSection, parseSpecsRequired } from './markdown-utils';
export {
  VFS_OUTPUT_MAP,
  EXPECTED_FIRST_HEADERS,
  type TargetLanguagePolicy,
  getTargetLanguagePolicy,
  shouldPersistAgentOutput,
} from './stage-artifact-map';
export { validateArchitectOutput } from './architecture-validator';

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

export function extractDependencyInterface(filePath: string, content: string): string {
  return extractDependencyInterfaceAST(filePath, content);
}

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
  }

  if (backendSpec) {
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
