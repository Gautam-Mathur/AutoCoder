/**
 * @file src/app/api/conversations/[id]/download/route.ts
 * @description API route (`GET /api/conversations/[id]/download`) that flushes
 * the conversation's virtual filesystem to disk, packages `projects/<id>/` into
 * a ZIP archive via the system `zip` CLI, and streams the archive as an attachment.
 */

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { flushVfsToDisk } from '@/lib/agents/ruflo/vfs';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';

/**
 * Promisified wrapper around `child_process.execFile` used to invoke `zip`
 * without spawning a shell.
 */
const execFilePromise = promisify(execFile);

/**
 * Packages the generated project workspace for conversation `id` into a ZIP
 * archive and returns it as a binary attachment response.
 *
 * @param request - Incoming Next.js GET request.
 * @param context - Route parameters containing the conversation `id`.
 * @returns Binary `application/zip` response or JSON error (401/403/404/500).
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate caller and verify ownership of the target conversation.
    const session = await getAuthenticatedSession(request);
    const { id } = await context.params;
    const access = await verifyConversationOwnership(id, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    // Flush any in-memory/database virtual files to disk before creating zip archive
    await flushVfsToDisk(id);

    const projectDir = path.join(process.cwd(), 'projects', id);

    // Ensure the flushed project directory exists on disk before archiving.
    if (!fs.existsSync(projectDir)) {
      return NextResponse.json({ error: 'Project folder not found' }, { status: 404 });
    }

    const tempZipPath = path.join(process.cwd(), 'projects', `${id}.zip`);
    
    // Remove any stale temporary zip left by an earlier failed download attempt.
    if (fs.existsSync(tempZipPath)) {
      fs.unlinkSync(tempZipPath);
    }

    // Run system zip safely via execFile without shell interpretation
    await execFilePromise('zip', ['-r', tempZipPath, '.'], { cwd: projectDir });

    if (!fs.existsSync(tempZipPath)) {
      return NextResponse.json({ error: 'Failed to package files' }, { status: 500 });
    }

    // Read generated archive into memory and immediately clean up the temporary file.
    const fileBuffer = fs.readFileSync(tempZipPath);
    fs.unlinkSync(tempZipPath);

    return new Response(fileBuffer, {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="autocoder-project-${id}.zip"`,
      },
    });
  } catch (err: any) {
    // Provide an actionable message when the host lacks the `zip` binary (ENOENT).
    const errorMsg = err.code === 'ENOENT'
      ? 'System "zip" utility is not installed on the host environment. Please install zip to download projects as archives.'
      : err.message;
    return NextResponse.json({ error: errorMsg }, { status: 500 });
  }
}
