/**
 * @fileoverview Canonical Project Artifact Manifest management and rendering utilities.
 *
 * Synchronizes file-level ownership, lifecycle states (`PLANNED` through `VERIFIED`),
 * dependencies, and folder-tree views in Prisma from `architecture.md` and subsequent
 * VFS materialization events, serving as the single source of truth for file inventories.
 */
import { prisma } from '../../../db';
import { normalizeProjectPath, isControlPlaneArtifact } from '../workspace-policy';
import { parseArchitecture } from '../architecture-parser';

/**
 * Lifecycle state of an artifact entry in the canonical manifest.
 */
type ManifestFileState =
  | 'PLANNED'
  | 'SPECIFIED'
  | 'CREATED'
  | 'MODIFIED'
  | 'VERIFIED'
  | 'DEPRECATED';

/**
 * Coarse functional category of a tracked manifest artifact.
 */
type ManifestArtifactType = 'spec' | 'source' | 'schema' | 'config' | 'test' | 'style' | 'doc';

/**
 * Input payload shape for creating or updating a canonical manifest entry.
 */
interface CanonicalManifestItemInput {
  filePath: string;
  artifactId?: string;
  artifactType?: ManifestArtifactType;
  responsibleModule: string;
  sharedOwners?: string[];
  responsibleAgent?: string;
  artifactVersion?: number;
  creationStatus?: ManifestFileState;
  classification?: 'REQUIRED' | 'OPTIONAL';
  dependencies?: string[];
  currentLocation?: string;
  validationStatus?: 'PENDING' | 'VALID' | 'INVALID';
  contentHash?: string;
}

/**
 * Infers a `ManifestArtifactType` from a file's extension or conventional path.
 */
function inferArtifactType(filePath: string): ManifestArtifactType {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.prisma') || lower.endsWith('.sql')) return 'schema';
  if (/\.test\.|\.spec\.|__tests__\//i.test(lower)) return 'test';
  if (/\.(?:css|scss|sass|less)$/i.test(lower)) return 'style';
  if (/^(?:package\.json|tsconfig\.json|next\.config\.|\.env)/i.test(lower)) return 'config';
  if (/\.(?:md|txt)$/i.test(lower)) return isControlPlaneArtifact(lower) ? 'spec' : 'doc';
  return 'source';
}

/**
 * Infers the default responsible pipeline stage/agent from a file path and owning module name.
 */
function inferResponsibleAgent(filePath: string, modName: string): string {
  if (filePath.toLowerCase().endsWith('.prisma')) return 'System';
  if (/^backend_spec\.md$/i.test(filePath)) return 'System';
  if (/^ui_spec\.md$/i.test(filePath)) return 'Designer';
  if (/^architecture\.md$/i.test(filePath)) return 'Architect';
  if (/^blueprint\.md$/i.test(filePath)) return 'Blueprinter';
  if (/\.test\.|\.spec\./i.test(filePath)) return 'Tester';
  if (/security|auth/i.test(modName)) return 'Coder';
  return 'Coder';
}

/**
 * Section 5 & 5.1: Synchronizes the canonical Project Artifact Manifest from parsed architecture.md
 * without promoting PLANNED files to CREATED.
 */
export async function syncManifestFromArchitecture(params: {
  conversationId: string;
  pipelineRunId?: string;
  architectureContent: string;
  stageOwner?: string;
}) {
  const { conversationId, pipelineRunId, architectureContent } = params;
  const parsed = parseArchitecture(architectureContent);
  const allPaths = Array.from(new Set([...parsed.treeFiles, ...parsed.projectFiles])).map((p) =>
    normalizeProjectPath(p)
  );

  const existingRows = await prisma.canonicalArtifactEntry.findMany({
    where: { conversationId },
  });
  const existingByPath = new Map(existingRows.map((r) => [r.filePath.toLowerCase(), r]));

  const results = [];
  for (let i = 0; i < allPaths.length; i++) {
    const filePath = allPaths[i];
    const lower = filePath.toLowerCase();
    const owners = parsed.ownership.get(lower) || [];
    const primaryModule = owners[0] || 'Shared Configuration';
    const sharedOwners = owners.slice(1);
    const existing = existingByPath.get(lower);
    const modMeta = parsed.sections.modules.find((m) => m.name.toLowerCase() === primaryModule.toLowerCase());

    // Preserve CREATED / MODIFIED / VERIFIED if VFS already materialized this file; otherwise strictly PLANNED!
    const preservedCreated =
      existing && ['CREATED', 'MODIFIED', 'VERIFIED'].includes(existing.creationStatus)
        ? (existing.creationStatus as ManifestFileState)
        : ('PLANNED' as ManifestFileState);

    const row = await prisma.canonicalArtifactEntry.upsert({
      where: { conversationId_filePath: { conversationId, filePath } },
      create: {
        conversationId,
        pipelineRunId: pipelineRunId || null,
        filePath,
        artifactId: `ART-${String(i + 1).padStart(3, '0')}`,
        artifactType: inferArtifactType(filePath),
        responsibleModule: primaryModule,
        sharedOwnersJson: JSON.stringify(sharedOwners),
        responsibleAgent: modMeta?.responsibleAgent || inferResponsibleAgent(filePath, primaryModule),
        artifactVersion: 1,
        creationStatus: preservedCreated,
        classification: 'REQUIRED',
        dependenciesJson: JSON.stringify(modMeta?.dependsOn || []),
        currentLocation: filePath,
        validationStatus: parsed.parserErrors.length === 0 ? 'VALID' : 'PENDING',
      },
      update: {
        pipelineRunId: pipelineRunId || undefined,
        responsibleModule: primaryModule,
        sharedOwnersJson: JSON.stringify(sharedOwners),
        dependenciesJson: JSON.stringify(modMeta?.dependsOn || []),
        creationStatus: preservedCreated,
        validationStatus: parsed.parserErrors.length === 0 ? 'VALID' : 'PENDING',
      },
    });
    results.push(row);
  }

  return results;
}

/**
 * Section 5.4: Records explicit state transitions when an agent creates, modifies, verifies, or deprecates a file.
 */
export async function updateManifestFileState(params: {
  conversationId: string;
  pipelineRunId?: string;
  filePath: string;
  creationStatus: ManifestFileState;
  responsibleAgent?: string;
  responsibleModule?: string;
  sharedOwners?: string[];
  validationStatus?: 'PENDING' | 'VALID' | 'INVALID';
  contentHash?: string;
  dependencies?: string[];
}) {
  const normPath = normalizeProjectPath(params.filePath);
  const existing = await prisma.canonicalArtifactEntry.findUnique({
    where: { conversationId_filePath: { conversationId: params.conversationId, filePath: normPath } },
  });

  if (existing) {
    return prisma.canonicalArtifactEntry.update({
      where: { id: existing.id },
      data: {
        creationStatus: params.creationStatus,
        // Bump monotonic artifactVersion only on material content mutations (CREATED / MODIFIED).
        artifactVersion:
          params.creationStatus === 'MODIFIED' || params.creationStatus === 'CREATED'
            ? existing.artifactVersion + 1
            : existing.artifactVersion,
        ...(params.responsibleAgent ? { responsibleAgent: params.responsibleAgent } : {}),
        ...(params.responsibleModule ? { responsibleModule: params.responsibleModule } : {}),
        ...(params.sharedOwners ? { sharedOwnersJson: JSON.stringify(params.sharedOwners) } : {}),
        ...(params.validationStatus ? { validationStatus: params.validationStatus } : {}),
        ...(params.contentHash ? { contentHash: params.contentHash } : {}),
        ...(params.dependencies ? { dependenciesJson: JSON.stringify(params.dependencies) } : {}),
      },
    });
  }

  const count = await prisma.canonicalArtifactEntry.count({
    where: { conversationId: params.conversationId },
  });
  const mod = params.responsibleModule || 'Application';
  return prisma.canonicalArtifactEntry.create({
    data: {
      conversationId: params.conversationId,
      pipelineRunId: params.pipelineRunId || null,
      filePath: normPath,
      artifactId: `ART-${String(count + 1).padStart(3, '0')}`,
      artifactType: inferArtifactType(normPath),
      responsibleModule: mod,
      sharedOwnersJson: JSON.stringify(params.sharedOwners || []),
      responsibleAgent: params.responsibleAgent || inferResponsibleAgent(normPath, mod),
      artifactVersion: 1,
      creationStatus: params.creationStatus,
      classification: 'REQUIRED',
      dependenciesJson: JSON.stringify(params.dependencies || []),
      currentLocation: normPath,
      validationStatus: params.validationStatus || 'VALID',
      contentHash: params.contentHash || null,
    },
  });
}

/**
 * Fetches all non-deprecated canonical manifest entries for a conversation, sorted by `filePath`.
 */
export async function getCanonicalManifest(conversationId: string) {
  return prisma.canonicalArtifactEntry.findMany({
    where: { conversationId, creationStatus: { not: 'DEPRECATED' } },
    orderBy: { filePath: 'asc' },
  });
}

/**
 * Section 5.1: Single Source of Truth — generates the Project Files list directly from the canonical manifest.
 */
export function renderProjectFilesFromManifest(
  entries: Array<{ filePath: string; creationStatus?: string }>
): string[] {
  return Array.from(
    new Set(
      entries
        .filter((e) => e.creationStatus !== 'DEPRECATED')
        .map((e) => normalizeProjectPath(e.filePath))
    )
  ).sort();
}

/**
 * Section 5.1 & 5.2: Single Source of Truth — generates the formatted folder-tree view
 * from the exact same canonical manifest entries so Tree and Project Files can NEVER disagree.
 */
export function renderProjectTreeFromManifest(
  entries: Array<{ filePath: string; creationStatus?: string }>
): string {
  const active = renderProjectFilesFromManifest(entries);
  /** Internal trie node representing a directory or leaf file in the rendered tree. */
  interface TreeNode {
    name: string;
    children: Map<string, TreeNode>;
    isFile: boolean;
  }

  const root: TreeNode = { name: 'project-root/', children: new Map(), isFile: false };
  for (const filePath of active) {
    const parts = filePath.split('/').filter(Boolean);
    let curr = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      if (!curr.children.has(part)) {
        curr.children.set(part, {
          name: isLast ? part : `${part}/`,
          children: new Map(),
          isFile: isLast,
        });
      }
      curr = curr.children.get(part)!;
    }
  }

  const lines: string[] = ['project-root/'];
  const walk = (node: TreeNode, prefix: string) => {
    // Render subdirectories before files, sorting alphabetically within each group.
    const items = Array.from(node.children.values()).sort((a, b) => {
      if (a.isFile !== b.isFile) return a.isFile ? 1 : -1;
      return a.name.localeCompare(b.name);
    });
    items.forEach((child, idx) => {
      const isLast = idx === items.length - 1;
      lines.push(`${prefix}${isLast ? '└── ' : '├── '}${child.name}`);
      if (!child.isFile) {
        walk(child, `${prefix}${isLast ? '    ' : '│   '}`);
      }
    });
  };
  walk(root, '');
  return lines.join('\n');
}

/**
 * Section 5.2 & 5.3: Validates canonical manifest ownership (shared ownership & logical modules allowed;
 * planned files flagged clearly as not yet created on disk/VFS).
 */
export function validateManifestStateIntegrity(
  entries: Array<{
    filePath: string;
    responsibleModule: string;
    creationStatus: string;
  }>,
  logicalModules: string[] = []
) {
  const errors: string[] = [];
  const plannedOnly: string[] = [];
  const createdOrVerified: string[] = [];

  for (const e of entries) {
    if (!e.responsibleModule || e.responsibleModule === 'None') {
      errors.push(`Manifest Ownership Error: File "${e.filePath}" has missing or placeholder owner.`);
    }
    if (e.creationStatus === 'PLANNED' || e.creationStatus === 'SPECIFIED') {
      plannedOnly.push(e.filePath);
    } else if (['CREATED', 'MODIFIED', 'VERIFIED'].includes(e.creationStatus)) {
      createdOrVerified.push(e.filePath);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    plannedFiles: plannedOnly,
    materializedFiles: createdOrVerified,
    logicalModulesPermitted: logicalModules,
  };
}
