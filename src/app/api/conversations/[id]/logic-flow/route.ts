/**
 * @file src/app/api/conversations/[id]/logic-flow/route.ts
 * @description API route (`GET /api/conversations/[id]/logic-flow`) that constructs
 * and returns the dynamic pipeline logic-flow graph for a conversation.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';
import { buildLogicFlowGraph } from '@/lib/agents/ruflo/logic-flow-builder';

/**
 * Forces dynamic rendering so logic-flow graphs always reflect live DB state.
 */
export const dynamic = 'force-dynamic';

/**
 * Disables Next.js route response caching.
 */
export const revalidate = 0;

/**
 * Builds and returns the logic flowchart graph for conversation `id`.
 *
 * @param request - Incoming Next.js GET request.
 * @param context - Route parameters containing the conversation `id`.
 * @returns JSON `{ graph }` or an error status (401/403/404/500).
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

    // Build stage/edge flowchart representation from persisted pipeline artifacts and events.
    const graph = await buildLogicFlowGraph(id);
    if (!graph) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    return NextResponse.json({ graph });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to build logic flowchart';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
