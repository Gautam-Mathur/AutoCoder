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

export async function GET(request: NextRequest) {
  try {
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
