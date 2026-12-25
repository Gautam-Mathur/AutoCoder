import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';
import { getRegisteredAgentDirectory } from '@/lib/agents/ruflo/meeting-room/directory';
import {
  archiveMeetingRoom,
  getRoomFullState,
  reopenMeetingRoom,
} from '@/lib/agents/ruflo/meeting-room/room-service';
import { getWorkspaceCollaborationState } from '@/lib/agents/ruflo/meeting-room/shared-workspace';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ roomId: string }> }
) {
  try {
    const session = await getAuthenticatedSession(request);
    const { roomId } = await context.params;

    const room = await getRoomFullState(roomId);
    if (!room) {
      return NextResponse.json({ error: 'Meeting room not found' }, { status: 404 });
    }

    const access = await verifyConversationOwnership(room.conversationId, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const [
      conversation,
      workspaceCollab,
      vfsFiles,
      issues,
      requirements,
      resolutionBriefs,
      expertOutflows,
      repairs,
      manifestEntries,
      findings,
      reqChanges,
    ] = await Promise.all([
      prisma.conversation.findUnique({
        where: { id: room.conversationId },
        select: {
          id: true,
          title: true,
          status: true,
          currentStage: true,
          originalPrompt: true,
          pipelineRun: {
            select: { id: true, state: true, currentStage: true },
          },
        },
      }),
      getWorkspaceCollaborationState(room.conversationId),
      prisma.virtualFile.findMany({
        where: { conversationId: room.conversationId },
        orderBy: { filePath: 'asc' },
        select: { filePath: true, updatedAt: true },
      }),
      prisma.collaborationIssue.findMany({
        where: { conversationId: room.conversationId },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.requirementTraceItem.findMany({
        where: { conversationId: room.conversationId },
        orderBy: { reqCode: 'asc' },
      }),
      prisma.resolutionBrief.findMany({
        where: { conversationId: room.conversationId },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
      prisma.expertDeliverableOutflow.findMany({
        where: { conversationId: room.conversationId },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.repairPacketRecord.findMany({
        where: { conversationId: room.conversationId },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      prisma.canonicalArtifactEntry.findMany({
        where: { conversationId: room.conversationId },
        orderBy: { filePath: 'asc' },
      }),
      prisma.validationFindingRecord.findMany({
        where: { conversationId: room.conversationId },
        orderBy: { createdAt: 'desc' },
        take: 40,
      }),
      prisma.requirementChangeRecord.findMany({
        where: { conversationId: room.conversationId },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);

    const suppressedRepeats = issues.reduce((sum, i: any) => sum + (i.suppressedRepeats || 0), 0);
    const totalEvidenceContributions = issues.reduce((sum, i) => {
      try {
        const contribs = JSON.parse(i.contributionsJson || '[]');
        return sum + (Array.isArray(contribs) ? contribs.filter((c: any) => c.evidence).length : 0);
      } catch {
        return sum;
      }
    }, 0);
    const totalSolutionsCount = issues.filter((i) => i.proposedSolution && i.proposedSolution.trim().length > 0).length;
    const unresolvedDisagreements = issues.filter((i) =>
      ['OPEN', 'DISCUSSING', 'CHALLENGED', 'BLOCKED'].includes(i.status)
    ).length;
    const decisionsReached =
      (room.decisions || []).filter((d: any) => ['ACCEPTED', 'REJECTED', 'DEFERRED'].includes(d.status)).length +
      issues.filter((i) => i.status === 'ACCEPTED').length;

    const qualityIndicators = {
      newIssues: issues.length,
      newEvidence: totalEvidenceContributions,
      newSolutions: totalSolutionsCount,
      unresolvedDisagreements,
      repeatedContributionsSuppressed: suppressedRepeats,
      decisionsReached,
    };

    return NextResponse.json({
      room,
      conversation,
      agentDirectory: getRegisteredAgentDirectory(),
      workspaceCollab,
      files: vfsFiles.map((f) => f.filePath),
      governance: {
        issues,
        requirements,
        resolutionBriefs,
        expertOutflows,
        repairs,
        manifestEntries,
        findings,
        reqChanges,
        qualityIndicators,
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Failed to load room details' }, { status: 500 });
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ roomId: string }> }
) {
  try {
    const session = await getAuthenticatedSession(request);
    const { roomId } = await context.params;
    const existing = await prisma.meetingRoom.findUnique({ where: { id: roomId } });
    if (!existing) {
      return NextResponse.json({ error: 'Meeting room not found' }, { status: 404 });
    }

    const access = await verifyConversationOwnership(existing.conversationId, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const body = await request.json();
    if (body?.action === 'archive') {
      await archiveMeetingRoom({
        conversationId: existing.conversationId,
        reason: typeof body.reason === 'string' ? body.reason : 'Archived by human lead',
      });
    } else if (body?.action === 'reopen') {
      await reopenMeetingRoom({
        conversationId: existing.conversationId,
        pipelineRunId: existing.pipelineRunId || undefined,
      });
    }

    const updated = await getRoomFullState(roomId);
    return NextResponse.json({ room: updated });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Failed to update meeting room' }, { status: 500 });
  }
}
