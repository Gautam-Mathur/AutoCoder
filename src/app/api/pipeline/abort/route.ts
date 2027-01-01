/**
 * @file src/app/api/pipeline/abort/route.ts
 * @description API route (`POST /api/pipeline/abort`) that aborts an active
 * orchestrator execution for a conversation and persists its cancelled state.
 */

import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { abortPipelineExecution } from '@/lib/agents/ruflo/pipeline-lifecycle';
import { verifyConversationOwnership } from '@/lib/auth';

/**
 * Forces dynamic route execution so abort requests are never cached.
 */
export const dynamic = 'force-dynamic';

/**
 * Aborts the running pipeline for the specified `conversationId` after verifying
 * caller ownership.
 *
 * @param request - Incoming Next.js POST request with JSON `{ conversationId: string }`.
 * @returns JSON `{ success: true, message }` or an error response (400/401/403/500).
 */
export async function POST(request: NextRequest) {
  try {
    // Parse target conversationId from request payload.
    const { conversationId } = await request.json();

    if (!conversationId) {
      return NextResponse.json({ error: 'conversationId is required' }, { status: 400 });
    }

    // Verify caller owns the conversation before cancelling its pipeline.
    const auth = await verifyConversationOwnership(request, conversationId);
    if (!auth.authorized) {
      return NextResponse.json({ error: auth.error }, { status: auth.status });
    }

    // Abort internal Node orchestrator execution and persist Cancelled status
    await abortPipelineExecution(conversationId);

    return NextResponse.json({ success: true, message: 'Pipeline aborted by user.' });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
