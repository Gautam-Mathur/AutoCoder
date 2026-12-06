import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';
import { pipelineEvents } from '@/lib/agents/ruflo/pipeline-lifecycle';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ roomId: string }> }
) {
  const session = await getAuthenticatedSession(request);
  const { roomId } = await context.params;

  const room = await prisma.meetingRoom.findUnique({ where: { id: roomId } });
  if (!room) {
    return new Response(JSON.stringify({ error: 'Meeting room not found' }), { status: 404 });
  }

  const access = await verifyConversationOwnership(room.conversationId, session);
  if (!access.authorized) {
    return new Response(JSON.stringify({ error: access.error }), { status: access.status });
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      const send = (payload: any) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        } catch {
          // Stream closed
        }
      };

      send({ type: 'CONNECTED', roomId: room.id, conversationId: room.conversationId });

      const channel = `event:${room.conversationId}`;
      const handler = (event: any) => {
        if (
          typeof event?.type === 'string' &&
          (event.type.startsWith('MEETING_') || event.type === 'WORKSPACE_FILE_COLLABORATION' || event.type === 'PIPELINE_COMPLETE')
        ) {
          send(event);
        }
      };

      pipelineEvents.on(channel, handler);

      const keepAlive = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(': keepalive\n\n'));
        } catch {
          clearInterval(keepAlive);
        }
      }, 15000);

      request.signal.addEventListener('abort', () => {
        clearInterval(keepAlive);
        pipelineEvents.off(channel, handler);
        try {
          controller.close();
        } catch {}
      });
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
