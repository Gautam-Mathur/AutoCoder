import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';
import {
  DecisionStatus,
  proposeDecisionRecord,
  updateDecisionStatus,
} from '@/lib/agents/ruflo/meeting-room/room-service';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ roomId: string }> }
) {
  try {
    const session = await getAuthenticatedSession(request);
    const { roomId } = await context.params;
    const room = await prisma.meetingRoom.findUnique({ where: { id: roomId } });
    if (!room) {
      return NextResponse.json({ error: 'Meeting room not found' }, { status: 404 });
    }

    const access = await verifyConversationOwnership(room.conversationId, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const body = await request.json();
    if (!body?.title || !body?.decision) {
      return NextResponse.json({ error: 'title and decision are required' }, { status: 400 });
    }

    const record = await proposeDecisionRecord({
      roomId: room.id,
      threadId: typeof body.threadId === 'string' ? body.threadId : null,
      title: String(body.title),
      context: String(body.context || 'Meeting Room technical discussion'),
      problem: String(body.problem || body.title),
      alternatives: Array.isArray(body.alternatives) ? body.alternatives : [],
      participatingAgents: Array.isArray(body.participatingAgents) ? body.participatingAgents : ['Human'],
      argumentsPresented: Array.isArray(body.argumentsPresented) ? body.argumentsPresented : [],
      decision: String(body.decision),
      supportingEvidence: typeof body.supportingEvidence === 'string' ? body.supportingEvidence : '',
      associatedFiles: Array.isArray(body.associatedFiles) ? body.associatedFiles : [],
      status: (body.status as DecisionStatus) || 'PROPOSED',
      proposedBy: 'Human',
    });

    return NextResponse.json({ decision: record });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Failed to create decision record' }, { status: 500 });
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ roomId: string }> }
) {
  try {
    const session = await getAuthenticatedSession(request);
    const { roomId } = await context.params;
    const room = await prisma.meetingRoom.findUnique({ where: { id: roomId } });
    if (!room) {
      return NextResponse.json({ error: 'Meeting room not found' }, { status: 404 });
    }

    const access = await verifyConversationOwnership(room.conversationId, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const body = await request.json();
    if (!body?.decisionId || !body?.status) {
      return NextResponse.json({ error: 'decisionId and status are required' }, { status: 400 });
    }

    const updated = await updateDecisionStatus({
      decisionId: String(body.decisionId),
      status: body.status as DecisionStatus,
      actor: 'Human',
      supportingEvidence: typeof body.supportingEvidence === 'string' ? body.supportingEvidence : undefined,
    });

    return NextResponse.json({ decision: updated });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Failed to update decision status' }, { status: 500 });
  }
}
