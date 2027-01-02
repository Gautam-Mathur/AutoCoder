/**
 * @fileoverview Unified stage memory hydration and ledger exports.
 * Reconstructs {@link MemoryState} directly from authoritative `ArtifactVersion`
 * and `VirtualFile` records (removing the legacy duplicate `ExecutiveMemory` table).
 */
import crypto from 'crypto';
import { prisma } from '../../db';
import { isControlPlaneArtifact } from './workspace-policy';

/** Consolidated pipeline memory state reconstructed from authoritative artifacts & VFS. */
export interface MemoryState {
  originalPrompt?: string;
  taskSpec: any | null;       // Queen
  planner: any | null;        // Planner
  architect: any | null;      // Architect
  system: any | null;         // System
  designer: any | null;       // Designer
  blueprinter: any | null;    // Blueprinter
  coder: Record<string, any>; // Coder: filepath -> code content
  debugger: any | null;       // Debugger
  security: any | null;       // Security
  reviewer: any | null;       // Reviewer
  tester: any | null;         // Tester
  invalidated: string[];      // Invalidated agent stages needing re-run
  hashes: Record<string, string>;
  fileStateHistory: Record<string, string[]>;
  decisions: any[];
  qualityGateOverride?: boolean;
}

/**
 * Hydrates {@link MemoryState} for a conversation directly from accepted/invalidated
 * `ArtifactVersion` rows and non-control-plane `VirtualFile` rows.
 *
 * @param conversationId - Target conversation identifier.
 * @returns Reconstructed {@link MemoryState}.
 */
export async function loadStageMemoryState(conversationId: string): Promise<MemoryState> {
  const [artifacts, vfsRows] = await Promise.all([
    prisma.artifactVersion
      .findMany({
        where: {
          conversationId,
          state: { in: ['ACCEPTED', 'INVALIDATED'] },
        },
        orderBy: { version: 'asc' },
      })
      .catch(() => []),
    prisma.virtualFile
      .findMany({
        where: { conversationId },
        select: { filePath: true, content: true },
      })
      .catch(() => []),
  ]);

  const latestAccepted = (stageName: string): { content: string } | null => {
    const matches = artifacts.filter((a) => a.stageName === stageName && a.state === 'ACCEPTED');
    if (matches.length === 0) return null;
    return { content: matches[matches.length - 1].content };
  };

  const coderMap: Record<string, { content: string }> = {};
  const hashes: Record<string, string> = {};
  const fileStateHistory: Record<string, string[]> = {};

  for (const vf of vfsRows) {
    if (isControlPlaneArtifact(vf.filePath)) continue;
    const content = vf.content || '';
    coderMap[vf.filePath] = { content };
    const hash = crypto.createHash('md5').update(content).digest('hex');
    hashes[vf.filePath] = hash;
    fileStateHistory[vf.filePath] = [hash];
  }

  const invalidatedSet = new Set(
    artifacts.filter((a) => a.state === 'INVALIDATED').map((a) => a.stageName)
  );

  return {
    originalPrompt: '',
    taskSpec: latestAccepted('Queen'),
    planner: latestAccepted('Planner'),
    architect: latestAccepted('Architect'),
    system: latestAccepted('System'),
    designer: latestAccepted('Designer'),
    blueprinter: latestAccepted('Blueprinter'),
    coder: coderMap,
    debugger: latestAccepted('Debugger'),
    security: latestAccepted('Security'),
    reviewer: latestAccepted('Reviewer'),
    tester: latestAccepted('Tester'),
    invalidated: Array.from(invalidatedSet),
    hashes,
    fileStateHistory,
    decisions: [],
  };
}

export * from './stage-ledger';
