/**
 * @fileoverview Snapshot loader for the Logic Flow graph builder.
 * Aggregates Prisma conversation metadata, accepted artifacts, requirement traces,
 * VFS files (with disk project fallback), verification runs, and SSD findings
 * into a single `LogicFlowSnapshotInput`.
 */

import fs from 'fs';
import path from 'path';
import { prisma } from '../../db';
import type { LogicFlowSnapshotInput } from './logic-flow-types';
import { listMemoryRecords, readMemoryRecord } from './memory-storage';
import { assertValidConversationId, listVirtualFiles, readVirtualFilesBatch } from './vfs';

/**
 * Extracts Markdown content from a serialized `AgentOutput.validatedJson` payload,
 * falling back to the raw string when the payload is plain Markdown or unparseable.
 *
 * @param rawJson - Stored `validatedJson` column value.
 * @returns Extracted stage text content.
 */
function extractStageTextContent(rawJson: string): string {
  if (!rawJson) return '';
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (typeof parsed?.content === 'string') return parsed.content;
    if (parsed?.outflow && typeof (parsed.outflow as Record<string, unknown>).content === 'string') {
      return String((parsed.outflow as Record<string, unknown>).content);
    }
    return rawJson;
  } catch {
    return rawJson;
  }
}

/**
 * Reads up to `maxFiles` source files from `projects/<conversationId>` on disk
 * as a fallback/base layer beneath authoritative VFS rows.
 *
 * @param conversationId - Validated conversation identifier.
 * @param maxFiles - Upper bound on files read to keep graph loading bounded.
 * @returns Map of relative project file paths to UTF-8 contents.
 */
function readDiskWorkspaceFallback(conversationId: string, maxFiles = 55): Map<string, string> {
  const out = new Map<string, string>();
  try {
    assertValidConversationId(conversationId);
    const projectDir = path.join(/*turbopackIgnore: true*/ process.cwd(), 'projects', conversationId);
    if (!fs.existsSync(projectDir)) return out;
    const ignored = new Set(['node_modules', '.git', '.next', 'dist', 'build']);
    /** Recursively walks the project directory skipping build/vendor folders and oversized files. */
    const walk = (dir: string) => {
      if (out.size >= maxFiles) return;
      for (const entry of fs.readdirSync(dir)) {
        if (ignored.has(entry)) continue;
        const full = path.join(dir, entry);
        const stat = fs.statSync(full);
        if (stat.isDirectory()) {
          walk(full);
        } else {
          const rel = path.relative(projectDir, full).replace(/\\/g, '/');
          if (stat.size <= 250_000) {
            out.set(rel, fs.readFileSync(full, 'utf8'));
          }
          if (out.size >= maxFiles) return;
        }
      }
    };
    walk(projectDir);
  } catch {
    // Best-effort disk read
  }
  return out;
}

/**
 * Loads live database state, VFS source files, and SSD findings into a LogicFlowSnapshotInput.
 *
 * @param conversationId - Target conversation identifier.
 * @returns Hydrated `LogicFlowSnapshotInput`, or `null` if the conversation is not found.
 */
export async function loadLogicFlowSnapshotInput(
  conversationId: string
): Promise<LogicFlowSnapshotInput | null> {
  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: {
      id: true,
      title: true,
      status: true,
      currentStage: true,
      originalPrompt: true,
      outputs: {
        select: { agentName: true, stage: true, validatedJson: true },
        orderBy: { createdAt: 'desc' },
      },
      artifactVersions: {
        where: { state: 'ACCEPTED' },
        select: { filePath: true, stageName: true, content: true, version: true },
        orderBy: { version: 'desc' },
      },
      verificationRuns: {
        select: { success: true, failuresJson: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 1,
      },
    },
  });

  if (!conversation) return null;

  const [reqs, vfsFiles] = await Promise.all([
    prisma.requirementTraceItem
      .findMany({
        where: { conversationId },
        select: {
          reqCode: true,
          originalRequirement: true,
          interpretation: true,
          status: true,
          responsibleAgent: true,
        },
        orderBy: { reqCode: 'asc' },
      })
      .catch(() => []),
    listVirtualFiles(conversationId).catch(() => []),
  ]);

  const vfsContentMap =
    vfsFiles.length > 0
      ? await readVirtualFilesBatch(conversationId, vfsFiles.slice(0, 60)).catch(() => new Map<string, string>())
      : new Map<string, string>();
  const diskMap = readDiskWorkspaceFallback(conversationId, 60);

  // Layer VFS contents over disk fallback so unsynced/newer virtual edits always take precedence
  const sourceFiles = new Map<string, string>();
  for (const [k, v] of diskMap.entries()) sourceFiles.set(k, v);
  for (const [k, v] of vfsContentMap.entries()) sourceFiles.set(k, v);

  const specs: Record<string, string> = {};
  const specKeys = [
    'plan.md',
    'requirements.md',
    'architecture.md',
    'backend_spec.md',
    'ui_spec.md',
    'blueprint.md',
    'prisma/schema.prisma',
  ];

  for (const key of specKeys) {
    const vfsVal = sourceFiles.get(key);
    if (vfsVal) specs[key] = vfsVal;
  }
  for (const art of conversation.artifactVersions) {
    if (!specs[art.filePath] && art.content) {
      specs[art.filePath] = art.content;
    }
  }
  const stageToSpec: Record<string, string> = {
    Queen: 'plan.md',
    Planner: 'requirements.md',
    Architect: 'architecture.md',
    System: 'backend_spec.md',
    Designer: 'ui_spec.md',
    Blueprinter: 'blueprint.md',
  };
  const stageAgentsCompleted: string[] = [];
  for (const out of conversation.outputs) {
    if (!stageAgentsCompleted.includes(out.agentName)) stageAgentsCompleted.push(out.agentName);
    const mapped = stageToSpec[out.agentName];
    if (mapped && !specs[mapped]) {
      const text = extractStageTextContent(out.validatedJson);
      if (text) specs[mapped] = text;
    }
  }

  const findings: NonNullable<LogicFlowSnapshotInput['findings']> = [];
  try {
    const memIdx = listMemoryRecords({ conversationId, namespace: 'finding', includeStale: false });
    const records = await Promise.all(
      memIdx.entries.slice(0, 12).map((e) => readMemoryRecord({ conversationId, id: e.id }).catch(() => null))
    );
    for (const rec of records) {
      if (!rec) continue;
      findings.push({
        stageName: rec.stageName || 'Security',
        title: rec.title,
        content: rec.content,
        sourceId: rec.sourceId,
        stale: rec.stale,
      });
    }
  } catch {
    // Non-fatal if SSD memory dir not initialized yet
  }

  const latestVer = conversation.verificationRuns[0];
  let verificationFailures: string[] = [];
  if (latestVer?.failuresJson) {
    try {
      const parsed = JSON.parse(latestVer.failuresJson);
      if (Array.isArray(parsed)) verificationFailures = parsed.map((x) => String(x));
    } catch {}
  }

  return {
    conversationId: conversation.id,
    projectTitle: conversation.title,
    currentStage: conversation.currentStage,
    pipelineStatus: conversation.status,
    originalPrompt: conversation.originalPrompt || undefined,
    specs,
    sourceFiles,
    requirements: reqs,
    findings,
    verificationSuccess: latestVer ? latestVer.success : null,
    verificationFailures,
    stageAgentsCompleted,
  };
}
