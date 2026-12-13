import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';
import { abortPipelineExecution, recoverStalledActivePipelines } from '@/lib/agents/ruflo/orchestrator';
import fs from 'fs';
import path from 'path';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getAuthenticatedSession(request);
    const { id } = await context.params;
    const access = await verifyConversationOwnership(id, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    const conversation = await prisma.conversation.findFirst({
      where: { id, ownerId: session!.user.id },
      include: {
        outputs: true,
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

    if (conversation.status === 'Active') {
      void recoverStalledActivePipelines({ targetConversationId: id }).catch(() => {});
    }

    return NextResponse.json(conversation);
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getAuthenticatedSession(request);
    const { id } = await context.params;
    const access = await verifyConversationOwnership(id, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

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

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getAuthenticatedSession(request);
    const { id } = await context.params;
    const access = await verifyConversationOwnership(id, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    // 0. Abort any active pipeline/Ollama inference for this project before deleting
    await abortPipelineExecution(id).catch(() => {});

    // 1. Delete from database scoped to owner
    await prisma.conversation.deleteMany({
      where: { id, ownerId: session!.user.id },
    });

    // 2. Clean up compiled projects directory & SSD agent memory on disk if they exist
    const projectDir = path.join(process.cwd(), 'projects', id);
    if (fs.existsSync(projectDir)) {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
    const { deleteConversationMemoryDir } = await import('@/lib/agents/ruflo/memory-storage');
    deleteConversationMemoryDir(id);

    return NextResponse.json({ success: true });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
