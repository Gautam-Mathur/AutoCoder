import { PrismaClient } from '@prisma/client';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import path from 'path';

const globalForPrisma = global as unknown as { prisma: PrismaClient };

function createPrismaClient() {
  // Point to dev.db in the root directory as configured in .env / prisma.config.ts
  const dbPath = path.join(process.cwd(), 'dev.db');
  const adapter = new PrismaBetterSqlite3({ url: dbPath });
  const client = new PrismaClient({ adapter });
  // Configure WAL + busy_timeout once on connect so concurrent pipeline events & VFS writes avoid SQLITE_BUSY.
  void (async () => {
    try {
      await client.$executeRawUnsafe('PRAGMA journal_mode = WAL');
      await client.$executeRawUnsafe('PRAGMA busy_timeout = 5000');
      await client.$executeRawUnsafe('PRAGMA synchronous = NORMAL');
    } catch (err: any) {
      console.warn('[DB] Failed to configure SQLite WAL/busy_timeout pragmas:', err?.message || err);
    }
  })();
  return client;
}

export const prisma =
  globalForPrisma.prisma || createPrismaClient();

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;
