/**
 * @file scripts/prune_db.ts
 * @description Database and disk cleanup utility that removes stale temporary
 * test/benchmark conversations (matching known test ID prefixes) along with
 * orphaned `projects/` and `agent-memory/` directories, then runs SQLite `VACUUM`.
 */

import fs from 'fs';
import path from 'path';
import { prisma } from '../src/lib/db';

/**
 * Safely prunes old temporary test/benchmark conversations and orphaned test directories
 * without deleting real user projects, then vacuums SQLite if rows were deleted.
 *
 * Supports `--now` / `--all` (ignore 1-hour age cutoff) and `--vacuum` flags.
 */
async function main() {
  // Parse CLI flags controlling age cutoff bypass and forced SQLite vacuum.
  const immediate = process.argv.includes('--now') || process.argv.includes('--all');
  const forceVacuum = process.argv.includes('--vacuum') || immediate;
  // Default retention window is 1 hour unless `--now` / `--all` is supplied.
  const cutoff = new Date(Date.now() - 60 * 60 * 1000);
  // Only conversations whose IDs start with known automated test prefixes are eligible for deletion.
  const testConvPrefixes = [
    'test-',
    'bench-',
    'rca-',
    'v2-test-',
    'collab-',
    'room-',
    'contract-',
    'remediation-',
    'open-remediation-',
    'kanban-qual-',
    'org-',
    'solfirst-',
    'valint-',
    'rec-test-',
  ];

  // Query matching stale test conversations from SQLite.
  const candidates = await prisma.conversation.findMany({
    where: {
      OR: testConvPrefixes.map((prefix) => ({ id: { startsWith: prefix } })),
      ...(immediate ? {} : { updatedAt: { lt: cutoff } }),
    },
    select: { id: true, title: true },
  });

  console.log(`Found ${candidates.length} stale test conversation(s) to prune.`);
  let deleted = 0;
  for (const conv of candidates) {
    // Delete database record (cascading child rows) and remove corresponding disk workspaces.
    await prisma.conversation.delete({ where: { id: conv.id } }).catch(() => {});
    for (const root of ['projects', 'agent-memory']) {
      const dir = path.join(process.cwd(), root, conv.id);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    deleted++;
  }

  // Clean up orphaned disk directories belonging to deleted test-* IDs
  for (const root of ['projects', 'agent-memory']) {
    const base = path.join(process.cwd(), root);
    if (!fs.existsSync(base)) continue;
    for (const entry of fs.readdirSync(base)) {
      if (testConvPrefixes.some((p) => entry.startsWith(p))) {
        // Confirm no live DB conversation owns this directory before removing it.
        const exists = await prisma.conversation
          .findUnique({ where: { id: entry }, select: { id: true } })
          .catch(() => null);
        if (!exists) {
          fs.rmSync(path.join(base, entry), { recursive: true, force: true });
        }
      }
    }
  }

  // Reclaim SQLite free pages if any conversations were removed or vacuum was explicitly requested.
  if (deleted > 0 || forceVacuum) {
    await prisma.$executeRawUnsafe('VACUUM');
  }
  console.log(`Pruned ${deleted} test conversation(s) cleanly.`);
}

// Run pruning script and ensure Prisma Client disconnects cleanly on exit.
main()
  .catch((err) => {
    console.error('db:prune failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
