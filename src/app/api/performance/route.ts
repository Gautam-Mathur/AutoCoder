/**
 * @file src/app/api/performance/route.ts
 * @description API route (`/api/performance`) exposing runtime performance telemetry,
 * model runtime snapshots, worker pool status, SSD cache metrics (`GET`), and
 * runtime performance configuration updates (`PATCH`).
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedSession } from '@/lib/auth';
import {
  getModelRuntimeSnapshot,
  getPerformanceConfig,
  getTelemetrySummary,
  getWorkerPoolStatus,
  updatePerformanceConfig,
} from '@/lib/agents/ruflo/runtime';
import { getSsdCacheStats } from '@/lib/agents/ruflo/cache/ssd-cache-manager';

/**
 * Returns aggregated runtime performance metrics, model runtime state, worker
 * pool occupancy, active performance config, and SSD cache statistics.
 *
 * @param request - Incoming Next.js GET request.
 * @returns JSON performance snapshot or 401/500 error.
 */
export async function GET(request: NextRequest) {
  try {
    // Ensure caller is authenticated before exposing runtime telemetry.
    const session = await getAuthenticatedSession(request);
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    return NextResponse.json({
      telemetry: getTelemetrySummary(30),
      modelRuntime: getModelRuntimeSnapshot(),
      workerPool: getWorkerPoolStatus(),
      config: getPerformanceConfig(),
      ssdCache: getSsdCacheStats(),
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to read performance telemetry';
    return NextResponse.json(
      { error: message },
      { status: 500 }
    );
  }
}

/**
 * Applies partial updates to the in-process runtime performance configuration.
 *
 * @param request - Incoming Next.js PATCH request with partial performance config JSON.
 * @returns JSON `{ config }` containing the updated configuration or 400/401 error.
 */
export async function PATCH(request: NextRequest) {
  try {
    const session = await getAuthenticatedSession(request);
    if (!session) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const updated = updatePerformanceConfig(body || {});
    return NextResponse.json({ config: updated });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Invalid performance config';
    return NextResponse.json(
      { error: message },
      { status: 400 }
    );
  }
}
