/**
 * @file src/app/api/conversations/[id]/files/route.ts
 * @description API route (`GET /api/conversations/[id]/files`) returning a sorted,
 * deduplicated list of relative file paths belonging to a conversation across both
 * the Virtual File System (VFS) and the physical `projects/<id>/` directory.
 */

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { listVirtualFiles } from '@/lib/agents/ruflo/vfs';
import { getAuthenticatedSession, verifyConversationOwnership } from '@/lib/auth';

/**
 * Recursively collects relative file paths under `dir`, skipping standard build,
 * VCS, and dependency directories.
 *
 * @param dir - Current directory being traversed.
 * @param baseDir - Root directory used to compute relative paths.
 * @returns Array of POSIX-normalized relative file paths.
 */
function getFilesRecursively(dir: string, baseDir: string = dir): string[] {
  let results: string[] = [];
  if (!fs.existsSync(dir)) return [];
  const list = fs.readdirSync(dir);
  // Skip heavy or non-source directories when enumerating workspace files for the UI.
  const ignoredDirs = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.vscode']);
  list.forEach((file) => {
    if (ignoredDirs.has(file)) return;
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);
    if (stat && stat.isDirectory()) {
      results = results.concat(getFilesRecursively(filePath, baseDir));
    } else {
      // Normalize to forward slashes for cross-platform compatibility in the UI
      const relative = path.relative(baseDir, filePath).replace(/\\/g, '/');
      results.push(relative);
    }
  });
  return results;
}

/**
 * Lists all workspace files for conversation `id` by merging VFS entries with
 * physical disk files under `projects/<id>/`.
 *
 * @param request - Incoming Next.js GET request.
 * @param context - Route parameters containing the conversation `id`.
 * @returns JSON array of sorted relative file paths or an error response.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    // Authenticate caller and verify ownership of the conversation.
    const session = await getAuthenticatedSession(request);
    const { id } = await context.params;
    const access = await verifyConversationOwnership(id, session);
    if (!access.authorized) {
      return NextResponse.json({ error: access.error }, { status: access.status });
    }

    // Deduplicate paths present in both VFS and physical disk.
    const fileSet = new Set<string>();

    // 1. Fetch VFS Virtual Workspace files
    const virtualFiles = await listVirtualFiles(id);
    virtualFiles.forEach((f) => fileSet.add(f.replace(/\\/g, '/')));

    // 2. Fetch Physical Disk Workspace files
    const projectDir = path.join(process.cwd(), 'projects', id);
    if (fs.existsSync(projectDir)) {
      const diskFiles = getFilesRecursively(projectDir);
      diskFiles.forEach((f) => fileSet.add(f));
    }

    const sortedFiles = Array.from(fileSet).sort();
    return NextResponse.json(sortedFiles);
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
