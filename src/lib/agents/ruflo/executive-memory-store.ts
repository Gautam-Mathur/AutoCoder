import { prisma } from '../../db';
import crypto from 'crypto';

export interface MemoryState {
  originalPrompt?: string;
  // Specification Phase
  taskSpec: any | null;       // Queen
  planner: any | null;        // Planner
  architect: any | null;      // Architect

  // Implementation Phase
  system: any | null;         // System
  designer: any | null;       // Designer
  blueprinter: any | null;    // Blueprinter
  coder: Record<string, any>; // Coder: filepath -> code content

  // Verification Phase
  debugger: any | null;       // Debugger
  security: any | null;       // Security
  reviewer: any | null;       // Reviewer
  tester: any | null;         // Tester

  // Metadata / State Tracking
  invalidated: string[];      // Invalidated agent stages needing re-run
  hashes: Record<string, string>; // Filepath -> MD5 hash mapping
  fileStateHistory: Record<string, string[]>; // Filepath -> MD5 hashes history list
  decisions: any[];           // Historical LLM decisions log
  qualityGateOverride?: boolean; // Override flag for quality gate
}

export async function loadExecutiveMemory(conversationId: string): Promise<MemoryState> {
  const rows = await prisma.executiveMemory.findMany({
    where: { conversationId },
    orderBy: { sequence: 'asc' },
  });

  const latestActive = (agentName: string): string | null => {
    const matches = rows.filter(r => r.agentName === agentName && r.status === 'ACTIVE');
    if (!matches.length) return null;
    return matches[matches.length - 1].contentMd;
  };

  const coderMap: Record<string, any> = {};
  const coderRows = rows.filter(r => r.agentName === 'Coder' && r.status === 'ACTIVE' && r.filePath);
  for (const row of coderRows) {
    coderMap[row.filePath!] = { content: row.contentMd };
  }

  const hashes: Record<string, string> = {};
  const fileStateHistory: Record<string, string[]> = {};
  const allCoderRows = rows.filter(r => r.agentName === 'Coder' && r.filePath && r.contentHash);
  for (const row of allCoderRows) {
    const fp = row.filePath!;
    if (!fileStateHistory[fp]) fileStateHistory[fp] = [];
    fileStateHistory[fp].push(row.contentHash!);
    if (row.status === 'ACTIVE') {
      hashes[fp] = row.contentHash!;
    }
  }

  const invalidatedSet = new Set(
    rows.filter(r => r.status === 'INVALIDATED').map(r => r.agentName)
  );

  const wrap = (md: string | null): any | null =>
    md ? { content: md } : null;

  return {
    originalPrompt: '',
    taskSpec:    wrap(latestActive('Queen')),
    planner:     wrap(latestActive('Planner')),
    architect:   wrap(latestActive('Architect')),
    system:      wrap(latestActive('System')),
    designer:    wrap(latestActive('Designer')),
    blueprinter: wrap(latestActive('Blueprinter')),
    coder:       coderMap,
    debugger:    wrap(latestActive('Debugger')),
    security:    wrap(latestActive('Security')),
    reviewer:    wrap(latestActive('Reviewer')),
    tester:      wrap(latestActive('Tester')),
    invalidated: Array.from(invalidatedSet),
    hashes,
    fileStateHistory,
    decisions:   [],
  };
}

export async function writeExecutiveMemoryRecord(params: {
  conversationId: string;
  agentName: string;
  contentMd: string;
  filePath?: string;
  tokenCount?: number;
  durationMs?: number;
  consumedInferenceIds?: string[];
}): Promise<string> {
  const contentHash = crypto.createHash('md5').update(params.contentMd).digest('hex');

  if (params.agentName === 'Coder' && params.filePath) {
    await prisma.executiveMemory.updateMany({
      where: {
        conversationId: params.conversationId,
        agentName: 'Coder',
        filePath: params.filePath,
        status: { in: ['ACTIVE', 'INVALIDATED'] },
      },
      data: { status: 'SUPERSEDED' },
    });
  } else {
    await prisma.executiveMemory.updateMany({
      where: {
        conversationId: params.conversationId,
        agentName: params.agentName,
        status: { in: ['ACTIVE', 'INVALIDATED'] },
      },
      data: { status: 'SUPERSEDED' },
    });
  }

  const lastRow = await prisma.executiveMemory.findFirst({
    where: { conversationId: params.conversationId, agentName: params.agentName },
    orderBy: { sequence: 'desc' },
    select: { sequence: true },
  });
  const nextSeq = (lastRow?.sequence ?? 0) + 1;

  const raw = `${params.conversationId}:${params.agentName}:${nextSeq}`;
  const shortHash = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 6);
  const inferenceId = `${params.agentName}-${nextSeq}-${shortHash}`;

  await prisma.executiveMemory.create({
    data: {
      conversationId: params.conversationId,
      agentName:      params.agentName,
      inferenceId,
      sequence:       nextSeq,
      contentMd:      params.contentMd,
      filePath:       params.filePath ?? null,
      tokenCount:     params.tokenCount ?? 0,
      durationMs:     params.durationMs ?? 0,
      consumedIds:    JSON.stringify(params.consumedInferenceIds ?? []),
      status:         'ACTIVE',
      contentHash,
    },
  });

  return inferenceId;
}

export async function updateExecutiveMemoryStatus(
  conversationId: string,
  agentName: string,
  status: 'INVALIDATED' | 'ACTIVE'
): Promise<void> {
  await prisma.executiveMemory.updateMany({
    where: { conversationId, agentName, status: 'ACTIVE' },
    data: { status },
  });
}
