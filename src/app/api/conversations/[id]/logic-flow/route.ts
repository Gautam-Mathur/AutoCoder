import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';
import { buildLogicFlowGraph } from '@/lib/agents/ruflo/logic-flow-builder';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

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
