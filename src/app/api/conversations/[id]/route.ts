/**
 * @file src/app/api/conversations/[id]/route.ts
 * @description CRUD API route for a single conversation (`GET`, `PATCH`, `DELETE`
 * on `/api/conversations/[id]`), handling ownership checks, stalled-pipeline
 * recovery triggers, metadata updates, and full artifact/cache purge on deletion.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';
import { recoverStalledActivePipelines } from '@/lib/agents/ruflo/pipeline-recovery';
import { abortPipelineExecution } from '@/lib/agents/ruflo/pipeline-lifecycle';
import fs from 'fs';
import path from 'path';

/**
 * Retrieves conversation details, agent outputs, active pipeline run state,
 * recent pipeline events, and execution history for conversation `id`.
 * Triggers background recovery if the conversation is marked `Active`.
 *
 * @param request - Incoming Next.js GET request.
 * @param context - Route parameters containing the conversation `id`.
 * @returns JSON representation of the conversation or an error status.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate caller and verify conversation ownership.
    const session = await getAuthenticatedSession(request);
    const { id } = await context.params;
    const access = await verifyConversationOwnership(id, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    // Fetch conversation scoped to owner along with related outputs, run state, recent events, and logs.
    const conversation = await prisma.conversation.findFirst({
      where: { id, ownerId: session!.user.id },
      include: {
        artifactVersions: {
          where: { state: 'ACCEPTED' },
          orderBy: { version: 'desc' },
        },
        pipelineRun: true,
        pipelineEvents: {
          orderBy: { sequence: 'desc' },
          take: 25,
        },
        history: {
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!conversation) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    // Kick off non-blocking stalled-pipeline recovery if this conversation is still marked Active.
    if (conversation.status === 'Active') {
      void recoverStalledActivePipelines({ targetConversationId: id }).catch(() => {});
    }

    return NextResponse.json(conversation);
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

/**
 * Updates mutable conversation metadata (`title` and/or `originalPrompt`) for
 * conversation `id`.
 *
 * @param request - Incoming Next.js PATCH request with JSON body.
 * @param context - Route parameters containing the conversation `id`.
 * @returns JSON representation of the updated conversation record.
 */
export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate caller and verify ownership before applying metadata updates.
    const session = await getAuthenticatedSession(request);
    const { id } = await context.params;
    const access = await verifyConversationOwnership(id, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    // Extract and sanitize permitted editable fields (`title`, `originalPrompt` / `prompt`).
    const body = await request.json();
    const updateData: any = {};

    if (typeof body?.title === 'string' && body.title.trim()) {
      updateData.title = body.title.trim();
    }
    if (typeof body?.originalPrompt === 'string') {
      updateData.originalPrompt = body.originalPrompt.trim();
    } else if (typeof body?.prompt === 'string') {
      updateData.originalPrompt = body.prompt.trim();
    }

    const updated = await prisma.conversation.update({
      where: { id },
      data: updateData,
    });

    return NextResponse.json(updated);
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

/**
 * Permanently deletes conversation `id`, aborting any active pipeline run and
 * purging all associated DB tables, disk files, SSD memory/cache, and RAM caches.
 *
 * @param request - Incoming Next.js DELETE request.
 * @param context - Route parameters containing the conversation `id`.
 * @returns JSON `{ success: true }` or an error response.
 */
export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate caller and verify conversation ownership prior to deletion.
    const session = await getAuthenticatedSession(request);
    const { id } = await context.params;
    const access = await verifyConversationOwnership(id, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    // Purge DB records (including non-FK tables), projects/<id>/, SSD memory,
    // 5 GB SSD cache entries, RAM context/continuity caches, and active pipeline/preview.
    const { purgeConversationArtifactsAndCaches } = await import('@/lib/agents/ruflo/project-cleanup');
    await purgeConversationArtifactsAndCaches(id, {
      deleteDbRecord: true,
      deleteDiskProjectDir: true,
      abortActivePipeline: true,
    });

    return NextResponse.json({ success: true });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
