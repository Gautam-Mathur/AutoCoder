import fs from 'fs';
import path from 'path';
import { prisma } from '../src/lib/db';

/**
 * Safely prunes old temporary test/benchmark conversations and orphaned test directories
 * without deleting real user projects, then vacuums SQLite if rows were deleted.
 */
async function main() {
  const immediate = process.argv.includes('--now') || process.argv.includes('--all');
  const forceVacuum = process.argv.includes('--vacuum') || immediate;
  const cutoff = new Date(Date.now() - 60 * 60 * 1000);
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
        const exists = await prisma.conversation
          .findUnique({ where: { id: entry }, select: { id: true } })
          .catch(() => null);
        if (!exists) {
          fs.rmSync(path.join(base, entry), { recursive: true, force: true });
        }
      }
    }
  }

  if (deleted > 0 || forceVacuum) {
    await prisma.$executeRawUnsafe('VACUUM');
  }
  console.log(`Pruned ${deleted} test conversation(s) cleanly.`);
}

main()
  .catch((err) => {
    console.error('db:prune failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
