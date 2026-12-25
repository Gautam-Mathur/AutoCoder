import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';
import { isMeetingRoomEnabled } from '@/lib/agents/ruflo/meeting-room/config';
import {
  runInflowAuditAndDiscussion,
  runQueenDirectiveTeamDiscussion,
} from '@/lib/agents/ruflo/meeting-room/collaboration-engine';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ roomId: string }> }
) {
  try {
    if (!isMeetingRoomEnabled()) {
      return NextResponse.json({ error: 'Meeting Room feature is disabled' }, { status: 403 });
    }

    const session = await getAuthenticatedSession(request);
    const { roomId } = await context.params;
    const room = await prisma.meetingRoom.findUnique({ where: { id: roomId } });
    if (!room) {
      return NextResponse.json({ error: 'Meeting room not found' }, { status: 404 });
    }
    if (room.status !== 'ACTIVE') {
      return NextResponse.json({ error: 'Cannot start autonomous discussion in archived room' }, { status: 409 });
    }

    const access = await verifyConversationOwnership(room.conversationId, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const convo = await prisma.conversation.findUnique({
      where: { id: room.conversationId },
      select: { currentStage: true },
    });

    const vfsRecords = await prisma.virtualFile.findMany({
      where: {
        conversationId: room.conversationId,
        filePath: {
          in: ['plan.md', 'requirements.md', 'architecture.md', 'backend_spec.md', 'ui_spec.md', 'blueprint.md'],
        },
      },
    });

    const inflowArtifacts: Record<string, string> = {};
    for (const vf of vfsRecords) {
      inflowArtifacts[vf.filePath] = vf.content;
    }

    const targetStage = convo?.currentStage || 'Planner';
    let result: any = null;

    if (inflowArtifacts['plan.md'] && targetStage === 'Planner') {
      result = await runQueenDirectiveTeamDiscussion({
        conversationId: room.conversationId,
        pipelineRunId: room.pipelineRunId || undefined,
        queenPlanMd: inflowArtifacts['plan.md'],
      });
    } else if (Object.keys(inflowArtifacts).length > 0) {
      result = await runInflowAuditAndDiscussion({
        conversationId: room.conversationId,
        pipelineRunId: room.pipelineRunId || undefined,
        stageName: targetStage,
        inflowArtifacts,
      });
    }

    return NextResponse.json({ ok: true, stage: targetStage, artifactsReviewed: Object.keys(inflowArtifacts), result });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Failed to run inflow discussion' }, { status: 500 });
  }
}
