/**
 * @file src/app/api/pipeline/stream/route.ts
 * @description Server-Sent Events (SSE) API route (`GET /api/pipeline/stream`)
 * that replays missed persisted `PipelineEvent` / `ExecutionHistory` entries,
 * subscribes to live background orchestrator events, emits 5-second keep-alive
 * pings, and atomically starts or attaches to the conversation's pipeline run.
 */

import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { runOrchestrator } from '@/lib/agents/ruflo/orchestrator';
import { startPipelineIfUnowned } from '@/lib/agents/ruflo/pipeline-recovery';
import { activePipelines, pipelineEvents } from '@/lib/agents/ruflo/pipeline-lifecycle';
import { verifyConversationOwnership } from '@/lib/auth';

/**
 * Forces dynamic rendering so SSE streams are never buffered or cached by Next.js.
 */
export const dynamic = 'force-dynamic';

/**
 * Opens an SSE stream for `conversationId`, supporting `Last-Event-ID` /
 * `lastEventId` sequence resumption and launching the pipeline if unowned.
 *
 * @param request - Incoming Next.js GET request with `conversationId` and optional `prompt` / `resume` params.
 * @returns `text/event-stream` `Response` or 400/401/403 error response.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const conversationId = searchParams.get('conversationId');
  const userPrompt = searchParams.get('prompt') || '';

  if (!conversationId) {
    return new Response('conversationId is required', { status: 400 });
  }

  // Verify caller owns the target conversation before opening the event stream.
  const auth = await verifyConversationOwnership(request, conversationId);
  if (!auth.authorized) {
    return new Response(JSON.stringify({ error: auth.error }), {
      status: auth.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Support SSE reconnect cursor via standard Last-Event-ID header or query fallback.
  const lastEventIdHeader = request.headers.get('Last-Event-ID') || searchParams.get('lastEventId');
  const lastSeq = lastEventIdHeader ? parseInt(lastEventIdHeader, 10) : 0;

  const encoder = new TextEncoder();

  // Create SSE stream
  const responseStream = new ReadableStream({
    async start(controller) {
      let seqCounter = isNaN(lastSeq) ? 0 : lastSeq;

      /**
       * Formats and enqueues a single SSE frame with an `id` and JSON `data` payload.
       */
      const sendEvent = (event: any, customId?: number) => {
        try {
          const eventId = customId !== undefined ? customId : ++seqCounter;
          controller.enqueue(
            encoder.encode(`id: ${eventId}\ndata: ${JSON.stringify(event)}\n\n`)
          );
        } catch (e) {
          // Stream closed
        }
      };

      // 1. Replay past pipeline events from SQLite filtering by sequence > lastSeq
      // Skip high-frequency historical streaming progress chunks from older sequences so we immediately replay up to the current stage!
      try {
        const maxSeqRec = await prisma.pipelineEvent.aggregate({
          _max: { sequence: true },
          where: { conversationId },
        });
        const maxSeq = maxSeqRec._max.sequence || 0;
        // Keep stream progress chunks only from the latest 100 sequences (active stage), skip older streaming flood
        const streamProgressThreshold = Math.max(0, maxSeq - 100);

        const events = await prisma.pipelineEvent.findMany({
          where: {
            conversationId,
            ...(lastSeq > 0 ? { sequence: { gt: lastSeq } } : {}),
            OR: [
              { eventType: { not: 'AGENT_STREAM_PROGRESS' } },
              { sequence: { gte: streamProgressThreshold } },
            ],
          },
          orderBy: { sequence: lastSeq > 0 ? 'asc' : 'desc' },
          take: 500,
        });

        // Reverse descending initial fetch so events replay in chronological ascending order.
        if (lastSeq === 0) {
          events.reverse();
        }

        if (events.length > 0) {
          for (const ev of events) {
            let parsedPayload: any = {};
            try {
              parsedPayload = JSON.parse(ev.payload);
            } catch (err) {
              parsedPayload = { message: ev.payload };
            }

            // Preserve structured event envelopes when payload already carries `type`.
            if (parsedPayload && typeof parsedPayload === 'object' && parsedPayload.type) {
              sendEvent(
                {
                  ...parsedPayload,
                  agent: parsedPayload.agent || ev.stageName,
                  stage: parsedPayload.stage || parsedPayload.agent || ev.stageName,
                  timestamp: parsedPayload.timestamp || ev.createdAt,
                },
                ev.sequence
              );
            } else {
              sendEvent(
                {
                  type: ev.eventType,
                  agent: ev.stageName,
                  stage: ev.stageName,
                  data: parsedPayload,
                  timestamp: ev.createdAt,
                },
                ev.sequence
              );
            }
          }
        } else {
          // Fallback to history logs replay if no pipeline events exist yet
          const historyLogs = await prisma.executionHistory.findMany({
            where: {
              conversationId,
              ...(lastSeq > 0 ? { sequence: { gt: lastSeq } } : {}),
            },
            orderBy: { sequence: 'asc' },
            take: 500,
            select: { sequence: true, stage: true, status: true, logs: true, createdAt: true },
          });

          for (const logItem of historyLogs) {
            if (logItem.status === 'Streaming') continue;
            sendEvent(
              {
                type: 'HISTORY_REPLAY',
                agent: logItem.stage,
                status: logItem.status,
                message: logItem.logs,
                timestamp: logItem.createdAt,
              },
              logItem.sequence
            );
          }
        }
      } catch (e) {
        // Ignore DB read errors during replay
      }

      // 2. Subscribe to live events emitted by background orchestrator
      const eventChannel = `event:${conversationId}`;
      const liveEventListener = (evt: any) => {
        sendEvent(evt);
      };
      pipelineEvents.on(eventChannel, liveEventListener);

      // High-frequency 5-second Keep-Alive PING interval to prevent proxy socket drops
      const pingInterval = setInterval(() => {
        sendEvent({ type: 'PING', message: 'keep-alive' });
      }, 5000);

      // 3. Clean up subscription when browser SSE connection aborts/reloads
      const abortHandler = () => {
        clearInterval(pingInterval);
        pipelineEvents.off(eventChannel, liveEventListener);
      };
      request.signal.addEventListener('abort', abortHandler);

      // 4. Atomic Pipeline ownership check & launch
      const conversation = await prisma.conversation.findUnique({
        where: { id: conversationId },
      });

      const isResume = searchParams.get('resume') === 'true';

      // Launch or attach only when the conversation is runnable (not Completed, and not Failed/Cancelled unless resuming).
      if (
        conversation &&
        conversation.status !== 'Completed' &&
        (conversation.status === 'Active' || (conversation.status !== 'Failed' && conversation.status !== 'Cancelled') || isResume)
      ) {
        // Persist a richer user prompt if provided on initial connect or resume.
        if (userPrompt && (!conversation.originalPrompt || userPrompt.length > conversation.originalPrompt.length)) {
          await prisma.conversation.update({
            where: { id: conversationId },
            data: { originalPrompt: userPrompt },
          });
        }

        if (conversation.status !== 'Active') {
          await prisma.conversation.update({
            where: { id: conversationId },
            data: { status: 'Active' },
          });
        }

        const promptToUse = userPrompt || conversation.originalPrompt || conversation.title || 'Software development request';

        // Atomically acquire pipeline execution lease or attach to an already-running worker.
        const launchResult = await startPipelineIfUnowned(
          conversationId,
          promptToUse,
          (evt: any) => sendEvent(evt),
          conversation.currentStage !== 'Queen' ? conversation.currentStage : undefined
        );

        if (!launchResult.started) {
          sendEvent({
            type: 'AGENT_LOG',
            message: 'Connected to active background pipeline execution.',
          });
        }
      }
    },
  });

  return new Response(responseStream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });
}
