import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';
import { isMeetingRoomEnabled } from '@/lib/agents/ruflo/meeting-room/config';
import {
  createMeetingThread,
  postMeetingMessage,
} from '@/lib/agents/ruflo/meeting-room/room-service';
import { dispatchCollaborativeResponses } from '@/lib/agents/ruflo/meeting-room/collaboration-engine';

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

    const access = await verifyConversationOwnership(room.conversationId, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const body = await request.json();
    const content = typeof body?.content === 'string' ? body.content.trim() : '';
    if (!content) {
      return NextResponse.json({ error: 'Message content is required' }, { status: 400 });
    }

    let threadId: string | null = typeof body.threadId === 'string' ? body.threadId : null;
    if (!threadId && typeof body.newThreadTitle === 'string' && body.newThreadTitle.trim()) {
      const thread = await createMeetingThread({
        roomId: room.id,
        topic: body.newThreadTitle.trim(),
        title: body.newThreadTitle.trim(),
        category: body.category || 'general',
        createdBy: 'Human',
      });
      threadId = thread.id;
    }

    const referencedFiles = Array.isArray(body.referencedFiles)
      ? body.referencedFiles.filter((f: unknown) => typeof f === 'string')
      : [];
    const explicitMentions = Array.isArray(body.mentions)
      ? body.mentions.filter((m: unknown) => typeof m === 'string')
      : [];

    const message = await postMeetingMessage({
      roomId: room.id,
      threadId,
      parentId: typeof body.parentId === 'string' ? body.parentId : null,
      authorName: 'Human',
      authorType: 'HUMAN',
      messageType: body.messageType || 'DISCUSSION',
      content,
      codeSnippet: typeof body.codeSnippet === 'string' ? body.codeSnippet : null,
      codeLanguage: typeof body.codeLanguage === 'string' ? body.codeLanguage : null,
      referencedFiles,
      mentions: explicitMentions,
      isImportant: Boolean(body.isImportant),
    });

    // Wake ONLY relevant agents if room is ACTIVE and dispatchResponses !== false
    let agentResponses: any[] = [];
    if (room.status === 'ACTIVE' && body.dispatchResponses !== false) {
      if (body.awaitResponses) {
        agentResponses = await dispatchCollaborativeResponses({
          roomId: room.id,
          triggerMessageId: message.id,
          authorName: 'Human',
          content,
          threadId,
          category: body.category,
          referencedFiles,
          explicitMentions,
        });
      } else {
        // Non-blocking targeted wake so human UX stays snappy while agents reply over SSE
        void dispatchCollaborativeResponses({
          roomId: room.id,
          triggerMessageId: message.id,
          authorName: 'Human',
          content,
          threadId,
          category: body.category,
          referencedFiles,
          explicitMentions,
        }).catch(() => {});
      }
    }

    return NextResponse.json({ message, threadId, agentResponses });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'Failed to post message' }, { status: 500 });
  }
}
