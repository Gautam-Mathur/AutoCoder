/**
 * @file src/app/api/conversations/route.ts
 * @description Collection API route (`/api/conversations`) for listing the
 * authenticated user's conversations (`GET`) and creating new project
 * conversations (`POST`).
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getAuthenticatedSession } from '@/lib/auth';
import { ensureProjectsDeletionWatcher } from '@/lib/agents/ruflo/project-cleanup';

/**
 * Lists all conversations owned by the authenticated session user ordered by
 * most recently updated, while ensuring the `projects/` deletion watcher is active.
 *
 * @param request - Optional incoming Next.js GET request.
 * @returns JSON array of `Conversation` records or 401/500 error.
 */
export async function GET(request?: NextRequest) {
  try {
    // Lazily initialize disk-deletion watcher to reconcile externally removed project folders.
    ensureProjectsDeletionWatcher();
    const session = await getAuthenticatedSession(request);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const list = await prisma.conversation.findMany({
      where: { ownerId: session.user.id },
      orderBy: { updatedAt: 'desc' },
    });
    return NextResponse.json(list);
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

/**
 * Creates a new `Conversation` in `Idle` status starting at the `Queen` stage,
 * deriving `ownerId` strictly from the authenticated session.
 *
 * @param request - Incoming Next.js POST request with optional `title` and `prompt` / `originalPrompt`.
 * @returns JSON representation of the newly created `Conversation` record.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getAuthenticatedSession(request);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Parse and normalize optional title and prompt fields with safe defaults.
    const body = await request.json();
    const title = typeof body?.title === 'string' && body.title.trim() ? body.title.trim() : 'New Autocoder Project';
    const originalPrompt = typeof body?.prompt === 'string' && body.prompt.trim()
      ? body.prompt.trim()
      : typeof body?.originalPrompt === 'string' && body.originalPrompt.trim()
      ? body.originalPrompt.trim()
      : null;

    // Owner ID is strictly derived from the authenticated session, never from client-supplied fields
    const conversation = await prisma.conversation.create({
      data: {
        ownerId: session.user.id,
        title,
        originalPrompt,
        status: 'Idle',
        currentStage: 'Queen',
      },
    });
    return NextResponse.json(conversation);
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
