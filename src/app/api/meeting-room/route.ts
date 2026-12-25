import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';
import { isMeetingRoomEnabled } from '@/lib/agents/ruflo/meeting-room/config';
import { getRegisteredAgentDirectory } from '@/lib/agents/ruflo/meeting-room/directory';
import {
  getOrCreateMeetingRoom,
  joinMeetingRoom,
} from '@/lib/agents/ruflo/meeting-room/room-service';

export async function GET(request: NextRequest) {
  try {
    const session = await getAuthenticatedSession(request);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const enabled = isMeetingRoomEnabled();
    const conversationId = request.nextUrl.searchParams.get('conversationId') || undefined;

    const conversations = await prisma.conversation.findMany({
      where: { ownerId: session.user.id },
      orderBy: { updatedAt: 'desc' },
      take: 30,
      select: {
        id: true,
        title: true,
        status: true,
        currentStage: true,
        originalPrompt: true,
        updatedAt: true,
        pipelineRun: {
          select: { id: true, state: true, currentStage: true },
        },
      },
    });

    const ownedIds = conversations.map((c) => c.id);

    const rooms = await prisma.meetingRoom.findMany({
      where: {
        conversationId: conversationId ? conversationId : { in: ownedIds },
      },
      orderBy: [{ status: 'asc' }, { updatedAt: 'desc' }],
      include: {
        conversation: {
          select: { id: true, title: true, status: true, currentStage: true },
        },
        _count: {
          select: { messages: true, threads: true, decisions: true, participants: true },
        },
      },
    });

    return NextResponse.json({
      enabled,
      rooms,
      conversations,
      agentDirectory: getRegisteredAgentDirectory(),
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Failed to load meeting rooms' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    if (!isMeetingRoomEnabled()) {
      return NextResponse.json({ error: 'Meeting Room feature is disabled' }, { status: 403 });
    }

    const session = await getAuthenticatedSession(request);
    const body = await request.json();
    const conversationId = body?.conversationId;
    if (!conversationId || typeof conversationId !== 'string') {
      return NextResponse.json({ error: 'conversationId is required' }, { status: 400 });
    }

    const access = await verifyConversationOwnership(conversationId, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const run = await prisma.pipelineRun.findUnique({ where: { conversationId } });
    const room = await getOrCreateMeetingRoom({
      conversationId,
      pipelineRunId: run?.id || null,
      title: typeof body.title === 'string' ? body.title : undefined,
      objective: typeof body.objective === 'string' ? body.objective : undefined,
      stageName: run?.currentStage || undefined,
    });

    await joinMeetingRoom({ roomId: room.id, agentName: 'Human' });

    return NextResponse.json({ room });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Failed to create meeting room' }, { status: 500 });
  }
}
