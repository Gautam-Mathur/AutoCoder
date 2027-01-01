/**
 * @fileoverview Singleton Prisma Client configured with the `better-sqlite3` adapter
 * and SQLite WAL / `busy_timeout` pragmas for concurrent pipeline persistence.
 */

import { PrismaClient } from '@prisma/client';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import path from 'path';

/** Global cache reference preventing duplicate PrismaClient instances during Next.js HMR. */
const globalForPrisma = global as unknown as { prisma: PrismaClient };

/**
 * Instantiates a new PrismaClient backed by `dev.db` and applies SQLite concurrency pragmas.
 */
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

/** Shared Prisma database client instance. */
export const prisma =
  globalForPrisma.prisma || createPrismaClient();

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = prisma;
