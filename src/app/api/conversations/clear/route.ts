import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getAuthenticatedSession } from '@/lib/auth';
import {
  purgeConversationArtifactsAndCaches,
  reconcileOrphanedProjectsAndCaches,
} from '@/lib/agents/ruflo/project-cleanup';

export async function POST(request: NextRequest) {
  try {
    const session = await getAuthenticatedSession(request);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (process.env.NODE_ENV === 'production') {
      const authHeader = request.headers.get('x-admin-secret');
      if (!authHeader || authHeader !== process.env.ADMIN_SECRET) {
        return NextResponse.json({ error: 'Unauthorized clear operation' }, { status: 401 });
      }
    }

    // 1. Find only conversations belonging to the authenticated owner
    const ownedConversations = await prisma.conversation.findMany({
      where: { ownerId: session.user.id },
      select: { id: true },
    });
    const ownedIds = ownedConversations.map((c) => c.id);

    // 2. Abort active pipelines and purge DB, projects/, SSD memory/cache, and RAM caches
    for (const id of ownedIds) {
      await purgeConversationArtifactsAndCaches(id, {
        deleteDbRecord: true,
        deleteDiskProjectDir: true,
        abortActivePipeline: true,
      });
    }

    // 3. Reconcile any leftover orphaned DB rows, agent-memory/, _ssd_cache, or projects/ dirs
    await reconcileOrphanedProjectsAndCaches({ purgeOrphanProjectDirs: true }).catch(() => {});

    return NextResponse.json({ success: true });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
