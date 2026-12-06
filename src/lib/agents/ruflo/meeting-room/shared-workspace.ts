import { prisma } from '../../../db';
import { createContentHash } from '../contracts/fingerprints';
import {
  FileMutationAuth,
  applyDiff,
  readVirtualFile,
  writeVirtualFile,
} from '../vfs';
import { normalizeProjectPath } from '../workspace-policy';
import { pipelineEvents } from '../pipeline-lifecycle';
import { postMeetingMessage } from './room-service';
import { isRegisteredAgent } from './directory';

export interface FileLockResult {
  acquired: boolean;
  filePath: string;
  lockedByAgent: string;
  conflictWithAgent?: string;
  expiresAt?: Date;
}

export interface CollaborativeMutationResult {
  success: boolean;
  conflict: boolean;
  filePath: string;
  agentName: string;
  baseHash: string | null;
  newHash: string | null;
  conflictDetails?: string;
  previousContent?: string | null;
  activityId?: string;
}

function hashOrNull(content: string | null): string | null {
  if (content === null || content === undefined) return null;
  return createContentHash(content);
}

/**
 * Acquires a per-file lock in a shared project workspace.
 * Does NOT lock unrelated files so multiple agents can modify different files concurrently.
 */
export async function acquireFileLock(params: {
  conversationId: string;
  filePath: string;
  agentName: string;
  expectedBaseHash?: string;
  ttlMs?: number;
}): Promise<FileLockResult> {
  const normPath = normalizeProjectPath(params.filePath);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + (params.ttlMs ?? 120_000));

  const existing = await prisma.workspaceFileLock.findUnique({
    where: {
      conversationId_filePath: {
        conversationId: params.conversationId,
        filePath: normPath,
      },
    },
  });

  if (
    existing &&
    existing.status === 'LOCKED' &&
    existing.lockedByAgent !== params.agentName &&
    existing.expiresAt > now
  ) {
    return {
      acquired: false,
      filePath: normPath,
      lockedByAgent: existing.lockedByAgent,
      conflictWithAgent: existing.lockedByAgent,
      expiresAt: existing.expiresAt,
    };
  }

  await prisma.workspaceFileLock.upsert({
    where: {
      conversationId_filePath: {
        conversationId: params.conversationId,
        filePath: normPath,
      },
    },
    update: {
      lockedByAgent: params.agentName,
      expectedBaseHash: params.expectedBaseHash || null,
      status: 'LOCKED',
      acquiredAt: now,
      expiresAt,
    },
    create: {
      conversationId: params.conversationId,
      filePath: normPath,
      lockedByAgent: params.agentName,
      expectedBaseHash: params.expectedBaseHash || null,
      status: 'LOCKED',
      acquiredAt: now,
      expiresAt,
    },
  });

  return {
    acquired: true,
    filePath: normPath,
    lockedByAgent: params.agentName,
    expiresAt,
  };
}

export async function releaseFileLock(params: {
  conversationId: string;
  filePath: string;
  agentName: string;
}): Promise<void> {
  const normPath = normalizeProjectPath(params.filePath);
  const existing = await prisma.workspaceFileLock.findUnique({
    where: {
      conversationId_filePath: {
        conversationId: params.conversationId,
        filePath: normPath,
      },
    },
  });
  if (!existing) return;
  if (existing.lockedByAgent === params.agentName || existing.expiresAt <= new Date()) {
    await prisma.workspaceFileLock.update({
      where: { id: existing.id },
      data: { status: 'RELEASED' },
    });
  }
}

/**
 * Shared collaborative file write:
 * - Enforces all existing VFS permissions via writeVirtualFile(..., auth)
 * - Checks per-file lock and optimistic concurrency (expectedBaseHash) to prevent silent overwrites
 * - Preserves previousContent + attributes every modification to the acting agent in WorkspaceFileActivity
 * - Posts conflict notices or change updates to active Meeting Room if roomId is provided
 */
export async function collaborativeWriteFile(params: {
  conversationId: string;
  filePath: string;
  content: string;
  agentName: string;
  auth: FileMutationAuth;
  expectedBaseHash?: string;
  roomId?: string;
  diffSummary?: string;
}): Promise<CollaborativeMutationResult> {
  const { conversationId, content, agentName, auth, expectedBaseHash, roomId, diffSummary } = params;
  const normPath = normalizeProjectPath(params.filePath);

  if (!isRegisteredAgent(agentName)) {
    throw new Error(`Security Exception: Unregistered agent "${agentName}" cannot mutate workspace files.`);
  }

  // Ensure acting stage matches caller's trusted runtime identity if not overridden cleanly
  const effectiveAuth: FileMutationAuth = {
    ...auth,
    stageName: auth.stageName || agentName,
  };

  const lockRes = await acquireFileLock({
    conversationId,
    filePath: normPath,
    agentName,
    expectedBaseHash,
  });

  if (!lockRes.acquired) {
    const details = `Concurrent lock conflict on "${normPath}": locked by "${lockRes.conflictWithAgent}".`;
    const currentContent = await readVirtualFile(conversationId, normPath);
    const activity = await prisma.workspaceFileActivity.create({
      data: {
        conversationId,
        roomId: roomId || null,
        filePath: normPath,
        agentName,
        operation: 'CONFLICT_DETECTED',
        baseHash: hashOrNull(currentContent),
        conflictDetected: true,
        conflictDetails: details,
        previousContent: currentContent,
      },
    });
    if (roomId) {
      await postMeetingMessage({
        roomId,
        authorName: agentName,
        authorType: 'AGENT',
        messageType: 'CHALLENGE',
        content: `Concurrent modification conflict on \`${normPath}\`: currently locked by @${lockRes.conflictWithAgent}. Please coordinate before overwriting.`,
        referencedFiles: [normPath],
        mentions: lockRes.conflictWithAgent ? [lockRes.conflictWithAgent] : [],
        isImportant: true,
      }).catch(() => {});
    }
    return {
      success: false,
      conflict: true,
      filePath: normPath,
      agentName,
      baseHash: hashOrNull(currentContent),
      newHash: null,
      conflictDetails: details,
      previousContent: currentContent,
      activityId: activity.id,
    };
  }

  try {
    const existingContent = await readVirtualFile(conversationId, normPath);
    const currentHash = hashOrNull(existingContent);

    if (expectedBaseHash && currentHash && currentHash !== expectedBaseHash) {
      const latestActivity = await prisma.workspaceFileActivity.findFirst({
        where: { conversationId, filePath: normPath, conflictDetected: false },
        orderBy: { createdAt: 'desc' },
        select: { agentName: true },
      });
      const priorEditor = latestActivity?.agentName;
      const details =
        `Stale base hash on "${normPath}": expected ${expectedBaseHash.slice(0, 8)}, actual ${currentHash.slice(0, 8)}` +
        (priorEditor ? ` (last edited by ${priorEditor})` : '');

      const activity = await prisma.workspaceFileActivity.create({
        data: {
          conversationId,
          roomId: roomId || null,
          filePath: normPath,
          agentName,
          operation: 'CONFLICT_DETECTED',
          baseHash: currentHash,
          conflictDetected: true,
          conflictDetails: details,
          previousContent: existingContent,
        },
      });

      if (roomId) {
        await postMeetingMessage({
          roomId,
          authorName: agentName,
          authorType: 'AGENT',
          messageType: 'ASSISTANCE_REQUEST',
          content: `Detected concurrent modification on \`${normPath}\` (${details}). Reviewing latest changes before integrating.`,
          referencedFiles: [normPath],
          mentions: priorEditor && isRegisteredAgent(priorEditor) ? [priorEditor] : [],
          isImportant: true,
        }).catch(() => {});
      }

      return {
        success: false,
        conflict: true,
        filePath: normPath,
        agentName,
        baseHash: currentHash,
        newHash: null,
        conflictDetails: details,
        previousContent: existingContent,
        activityId: activity.id,
      };
    }

    // Perform authorized VFS write (validates pipelineRunId, stageExecutionId, allowedMutationPaths, control-plane guard)
    await writeVirtualFile(conversationId, normPath, content, effectiveAuth);
    const newHash = createContentHash(content);
    const operation = existingContent === null ? 'CREATE' : 'EDIT';

    const activity = await prisma.workspaceFileActivity.create({
      data: {
        conversationId,
        roomId: roomId || null,
        filePath: normPath,
        agentName,
        operation,
        baseHash: currentHash,
        newHash,
        previousContent: existingContent,
        diffSummary: diffSummary || `${operation} (${content.length} bytes) by ${agentName}`,
        conflictDetected: false,
      },
    });

    pipelineEvents.emit(`event:${conversationId}`, {
      type: 'WORKSPACE_FILE_COLLABORATION',
      agent: agentName,
      message: `📝 ${agentName} ${operation === 'CREATE' ? 'created' : 'updated'} "${normPath}"`,
      data: {
        filePath: normPath,
        agentName,
        operation,
        baseHash: currentHash,
        newHash,
      },
    });

    return {
      success: true,
      conflict: false,
      filePath: normPath,
      agentName,
      baseHash: currentHash,
      newHash,
      previousContent: existingContent,
      activityId: activity.id,
    };
  } finally {
    await releaseFileLock({ conversationId, filePath: normPath, agentName }).catch(() => {});
  }
}

/**
 * Shared collaborative line-range diff backed by existing VFS applyDiff + conflict & attribution tracking.
 */
export async function collaborativeApplyDiff(params: {
  conversationId: string;
  filePath: string;
  startLine: number;
  endLine: number;
  replacement: string;
  agentName: string;
  auth: FileMutationAuth;
  expectedBaseHash?: string;
  roomId?: string;
  diffSummary?: string;
}): Promise<CollaborativeMutationResult> {
  const {
    conversationId,
    startLine,
    endLine,
    replacement,
    agentName,
    auth,
    expectedBaseHash,
    roomId,
    diffSummary,
  } = params;
  const normPath = normalizeProjectPath(params.filePath);

  if (!isRegisteredAgent(agentName)) {
    throw new Error(`Security Exception: Unregistered agent "${agentName}" cannot diff workspace files.`);
  }

  const effectiveAuth: FileMutationAuth = {
    ...auth,
    stageName: auth.stageName || agentName,
  };

  const lockRes = await acquireFileLock({
    conversationId,
    filePath: normPath,
    agentName,
    expectedBaseHash,
  });
  if (!lockRes.acquired) {
    return {
      success: false,
      conflict: true,
      filePath: normPath,
      agentName,
      baseHash: null,
      newHash: null,
      conflictDetails: `Concurrent lock conflict on "${normPath}": locked by "${lockRes.conflictWithAgent}".`,
    };
  }

  try {
    const previousContent = await readVirtualFile(conversationId, normPath);
    const baseHash = hashOrNull(previousContent);

    if (expectedBaseHash && baseHash && baseHash !== expectedBaseHash) {
      const details = `Stale base hash during diff on "${normPath}": expected ${expectedBaseHash.slice(0, 8)}, actual ${baseHash.slice(0, 8)}.`;
      const activity = await prisma.workspaceFileActivity.create({
        data: {
          conversationId,
          roomId: roomId || null,
          filePath: normPath,
          agentName,
          operation: 'CONFLICT_DETECTED',
          baseHash,
          conflictDetected: true,
          conflictDetails: details,
          previousContent,
        },
      });
      return {
        success: false,
        conflict: true,
        filePath: normPath,
        agentName,
        baseHash,
        newHash: null,
        conflictDetails: details,
        previousContent,
        activityId: activity.id,
      };
    }

    await applyDiff(
      conversationId,
      normPath,
      startLine,
      endLine,
      replacement,
      effectiveAuth,
      expectedBaseHash
    );
    const updatedContent = (await readVirtualFile(conversationId, normPath)) || '';
    const newHash = createContentHash(updatedContent);

    const activity = await prisma.workspaceFileActivity.create({
      data: {
        conversationId,
        roomId: roomId || null,
        filePath: normPath,
        agentName,
        operation: 'DIFF',
        baseHash,
        newHash,
        previousContent,
        diffSummary: diffSummary || `Lines ${startLine}-${endLine} modified by ${agentName}`,
        conflictDetected: false,
      },
    });

    pipelineEvents.emit(`event:${conversationId}`, {
      type: 'WORKSPACE_FILE_COLLABORATION',
      agent: agentName,
      message: `🛠️ ${agentName} patched lines ${startLine}-${endLine} of "${normPath}"`,
      data: { filePath: normPath, agentName, operation: 'DIFF', baseHash, newHash },
    });

    return {
      success: true,
      conflict: false,
      filePath: normPath,
      agentName,
      baseHash,
      newHash,
      previousContent,
      activityId: activity.id,
    };
  } finally {
    await releaseFileLock({ conversationId, filePath: normPath, agentName }).catch(() => {});
  }
}

export async function getWorkspaceCollaborationState(conversationId: string) {
  const [activeLocks, recentActivities, conflicts] = await Promise.all([
    prisma.workspaceFileLock.findMany({
      where: {
        conversationId,
        status: 'LOCKED',
        expiresAt: { gt: new Date() },
      },
      orderBy: { acquiredAt: 'desc' },
    }),
    prisma.workspaceFileActivity.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take: 40,
      select: {
        id: true,
        filePath: true,
        agentName: true,
        operation: true,
        baseHash: true,
        newHash: true,
        diffSummary: true,
        conflictDetected: true,
        conflictDetails: true,
        createdAt: true,
      },
    }),
    prisma.workspaceFileActivity.findMany({
      where: { conversationId, conflictDetected: true },
      orderBy: { createdAt: 'desc' },
      take: 15,
    }),
  ]);

  return { activeLocks, recentActivities, conflicts };
}
