/**
 * @fileoverview Bounded in-process async worker pool and dependency-aware DAG
 * scheduler for Ruflo agent tasks. Provides isolated worker contexts, in-flight
 * task deduplication, abortable queue waiting, and deadlock detection.
 */

import { AGENT_DEFS } from '../agents';
import { getPerformanceConfig } from './perf-config';
import { markTraceTimestamp, recordTraceMetrics, startExecutionTrace } from './telemetry';

/**
 * Input specification for scheduling an agent task on the persistent worker pool.
 */
interface WorkerTaskRequest<T> {
  taskId: string;
  agentName: string;
  conversationId?: string;
  dependsOn?: string[];
  signal?: AbortSignal;
  execute: (ctx: {
    workerId: string;
    correlationId: string;
    agentName: string;
    role: string;
    permissions: string[];
    isolatedHistory: any[];
  }) => Promise<T>;
}

/**
 * Snapshot of worker pool capacity, active concurrency, and throughput counters.
 */
interface WorkerPoolStatus {
  workerPoolSize: number;
  busyWorkers: number;
  pendingTasks: number;
  executedTasks: number;
  deduplicatedTasks: number;
}

/**
 * Process-wide worker pool singleton preserved across Next.js hot reloads.
 */
const globalWorkerPool = global as unknown as {
  __autocoderWorkerPool?: {
    busyWorkers: number;
    executedTasks: number;
    deduplicatedTasks: number;
    waiters: Array<() => void>;
    inflightByKey: Map<string, Promise<any>>;
  };
};

/**
 * Lazily initializes and returns the shared in-memory worker pool state.
 */
function getPoolState() {
  if (!globalWorkerPool.__autocoderWorkerPool) {
    globalWorkerPool.__autocoderWorkerPool = {
      busyWorkers: 0,
      executedTasks: 0,
      deduplicatedTasks: 0,
      waiters: [],
      inflightByKey: new Map(),
    };
  }
  return globalWorkerPool.__autocoderWorkerPool;
}

/**
 * Section 7: Runs an isolated agent task on a persistent lightweight in-process async worker
 * without spawning OS child processes or mixing conversation histories across agents.
 */
export async function runOnPersistentWorker<T>(
  request: WorkerTaskRequest<T>
): Promise<{ result: T; workerId: string; correlationId: string; deduplicated: boolean }> {
  const def = AGENT_DEFS[request.agentName];
  if (!def) {
    throw new Error(`Worker Pool Error: Unknown agent "${request.agentName}".`);
  }

  const state = getPoolState();
  const cfg = getPerformanceConfig();
  const dedupKey = request.conversationId ? `${request.conversationId}::${request.taskId}` : '';

  // Section 8: Task deduplication when identical in-flight task is already executing
  if (dedupKey && state.inflightByKey.has(dedupKey)) {
    state.deduplicatedTasks++;
    const result = await state.inflightByKey.get(dedupKey)!;
    return {
      result,
      workerId: 'dedup-shared',
      correlationId: `dedup-${request.taskId}`,
      deduplicated: true,
    };
  }

  const trace = startExecutionTrace({
    agentName: request.agentName,
    conversationId: request.conversationId,
  });

  // Enforce bounded worker concurrency; park excess tasks in FIFO waiter queue with abort support
  if (state.busyWorkers >= cfg.workerPoolSize) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(new Error(`Task "${request.taskId}" aborted waiting for worker.`));
      if (request.signal?.aborted) {
        onAbort();
        return;
      }
      request.signal?.addEventListener('abort', onAbort, { once: true });
      state.waiters.push(() => {
        request.signal?.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }

  state.busyWorkers++;
  const workerSlot = `worker-${((state.executedTasks % cfg.workerPoolSize) + 1)}`;
  markTraceTimestamp(trace.correlationId, 'agentActivatedAt');

  const execPromise = (async () => {
    try {
      // Construct an isolated execution context with fresh history and agent-scoped tool permissions
      const isolatedContext = {
        workerId: workerSlot,
        correlationId: trace.correlationId,
        agentName: request.agentName,
        role: def.name || request.agentName,
        permissions: [...def.tools],
        isolatedHistory: [] as any[],
      };
      const out = await request.execute(isolatedContext);
      state.executedTasks++;
      markTraceTimestamp(trace.correlationId, 'completedAt');
      recordTraceMetrics(trace.correlationId, { status: 'COMPLETED' });
      return out;
    } catch (err) {
      markTraceTimestamp(trace.correlationId, 'completedAt');
      recordTraceMetrics(trace.correlationId, { status: 'FAILED' });
      throw err;
    } finally {
      // Release deduplication entry, decrement active count, and wake next queued waiter
      if (dedupKey) state.inflightByKey.delete(dedupKey);
      state.busyWorkers = Math.max(0, state.busyWorkers - 1);
      const next = state.waiters.shift();
      if (next) next();
    }
  })();

  if (dedupKey) {
    state.inflightByKey.set(dedupKey, execPromise);
  }

  const result = await execPromise;
  return {
    result,
    workerId: workerSlot,
    correlationId: trace.correlationId,
    deduplicated: false,
  };
}

/**
 * Section 8: Dependency-aware scheduler. Executes independent tasks concurrently
 * on bounded workers while forcing dependent tasks to wait for prerequisites.
 */
export async function scheduleDependencyAwareTasks<T>(
  tasks: Array<WorkerTaskRequest<T>>
): Promise<Map<string, T>> {
  const results = new Map<string, T>();
  const pending = new Map(tasks.map((t) => [t.taskId, t]));
  const completedIds = new Set<string>();

  // Topological wave loop: dispatch all tasks whose dependencies have completed
  while (pending.size > 0) {
    const ready: WorkerTaskRequest<T>[] = [];
    for (const task of pending.values()) {
      const deps = task.dependsOn || [];
      const depsSatisfied = deps.every((d) => completedIds.has(d) || !pending.has(d));
      if (depsSatisfied) {
        ready.push(task);
      }
    }

    if (ready.length === 0) {
      const unresolved = Array.from(pending.keys()).join(', ');
      throw new Error(`Scheduler Deadlock / Cycle detected among tasks: ${unresolved}`);
    }

    await Promise.all(
      ready.map(async (task) => {
        const { result } = await runOnPersistentWorker(task);
        results.set(task.taskId, result);
        completedIds.add(task.taskId);
        pending.delete(task.taskId);
      })
    );
  }

  return results;
}

/**
 * Returns live worker pool utilization and deduplication metrics.
 */
export function getWorkerPoolStatus(): WorkerPoolStatus {
  const s = getPoolState();
  const cfg = getPerformanceConfig();
  return {
    workerPoolSize: cfg.workerPoolSize,
    busyWorkers: s.busyWorkers,
    pendingTasks: s.waiters.length,
    executedTasks: s.executedTasks,
    deduplicatedTasks: s.deduplicatedTasks,
  };
}
