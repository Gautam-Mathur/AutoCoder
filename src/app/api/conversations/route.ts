import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getAuthenticatedSession } from '@/lib/auth';
import { ensureProjectsDeletionWatcher } from '@/lib/agents/ruflo/project-cleanup';

export async function GET(request?: NextRequest) {
  try {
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

export async function POST(request: NextRequest) {
  try {
    const session = await getAuthenticatedSession(request);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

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
