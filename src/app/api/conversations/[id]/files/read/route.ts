/**
 * @file src/app/api/conversations/[id]/files/read/route.ts
 * @description API route (`GET /api/conversations/[id]/files/read?file=...`) that
 * reads a generated file's contents from the Virtual File System (VFS) first,
 * falling back to the conversation's physical workspace directory with path
 * traversal protection.
 */

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { readVirtualFile } from '@/lib/agents/ruflo/vfs';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';

/**
 * Reads the requested workspace file for conversation `id`, checking the DB-backed
 * VFS before falling back to `projects/<id>/<file>`.
 *
 * @param request - Incoming Next.js GET request with `?file=<relativePath>`.
 * @param context - Route parameters containing the conversation `id`.
 * @returns JSON `{ content: string }` or an error status (400/401/403/404/500).
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate caller and verify ownership of the conversation workspace.
    const session = await getAuthenticatedSession(request);
    const { id } = await context.params;
    const access = await verifyConversationOwnership(id, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    // Validate required `file` query parameter.
    const { searchParams } = new URL(request.url);
    const file = searchParams.get('file');

    if (!file) {
      return NextResponse.json({ error: 'file parameter is required' }, { status: 400 });
    }

    // 1. Primary Source of Truth: Check VFS Virtual Workspace
    const virtualContent = await readVirtualFile(id, file);
    if (virtualContent !== null) {
      return NextResponse.json({ content: virtualContent });
    }

    // 2. Fallback: Physical Disk Workspace
    const projectDir = path.resolve(process.cwd(), 'projects', id);
    const safePath = path.resolve(projectDir, file);

    // Prevent directory traversal attacks
    if (!safePath.startsWith(projectDir + path.sep) && safePath !== projectDir) {
      return NextResponse.json({ error: 'Forbidden path access' }, { status: 403 });
    }

    if (!fs.existsSync(safePath)) {
      return NextResponse.json({ error: 'File not found' }, { status: 404 });
    }

    // Reject directory paths so fs.readFileSync only reads regular files.
    if (fs.statSync(safePath).isDirectory()) {
      return NextResponse.json({ error: 'Requested path is a directory, not a file' }, { status: 400 });
    }

    const content = fs.readFileSync(safePath, 'utf8');
    return NextResponse.json({ content });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
