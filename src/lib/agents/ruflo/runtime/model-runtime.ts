/**
 * @fileoverview Shared local LLM runtime controller for Ollama model scheduling,
 * residency tracking (`/api/ps`), RAM-budgeted co-resident eviction, single-flight
 * auto-pull (`/api/pull`), prewarming, and graceful teardown unloading.
 */

import {
  computeHardwareInferenceEnvelope,
  estimateKvCacheMb,
  getPerformanceConfig,
  sampleHostResources,
} from './perf-config';
import {
  markTraceTimestamp,
  recordModelReload,
  setActiveQueueDepth,
} from './telemetry';

import { ModelRoutingError } from './model-router';

/**
 * Residency and execution lifecycle states of the local model runtime.
 */
export type ModelLifecycleState =
  | 'UNLOADED'
  | 'LOADING'
  | 'LOADED'
  | 'BUSY'
  | 'EVICTION_PENDING'
  | 'ERROR';

/**
 * Priority tiers governing queue ordering when multiple agents contend for generation slots.
 */
export type TaskPriority = 'CRITICAL' | 'HIGH' | 'NORMAL';

/**
 * Mutating model lifecycle operations coordinated via {@link withModelLifecycleLease}.
 */
export type ModelLifecycleOperation =
  | 'PREWARM'
  | 'PULL'
  | 'EVICT'
  | 'LOAD';

/**
 * Pending waiter entry for an exclusive model lifecycle mutation lease.
 */
interface LifecycleWaiter {
  operation: ModelLifecycleOperation;
  signal?: AbortSignal;
  resolve: () => void;
  reject: (err: Error) => void;
}

/**
 * Pending waiter entry queued while `activeGenerations >= maxConcurrentGenerations`.
 */
interface QueuedWaiter {
  id: string;
  agentName: string;
  modelName: string;
  priority: TaskPriority;
  enqueuedAt: number;
  signal?: AbortSignal;
  resolve: () => void;
  reject: (err: Error) => void;
}

/**
 * Numeric priority weights used by `drainQueue` to select the next waiter.
 */
const PRIORITY_WEIGHT: Record<TaskPriority, number> = {
  CRITICAL: 3,
  HIGH: 2,
  NORMAL: 1,
};

/**
 * Diagnostic snapshot of active models, queue depth, prewarm counters, and errors.
 */
export interface ModelRuntimeSnapshot {
  activeModel: string | null;
  loadedModels: string[];
  state: ModelLifecycleState;
  activeGenerations: number;
  maxConcurrentGenerations: number;
  maxLoadedModels: number;
  maxCoResidentModels: number;
  lastCoResidencySafe: boolean;
  failedEvictions: string[];
  lastResidencySyncAt: string | null;
  queueDepth: number;
  maxQueueDepth: number;
  prewarmedModels: string[];
  prewarmCount: number;
  modelReloadCount: number;
  lastError: string | null;
  lastActivityAt: string | null;
}

/**
 * Event payload emitted during model loading, ingestion, and eviction transitions.
 */
export interface ModelResidencyLifecycleEvent {
  phase: 'unloading' | 'unloaded' | 'evict_failed' | 'loading' | 'loaded' | 'ingesting';
  model: string;
  agentName?: string;
  conversationId?: string;
  targetModel?: string;
  reason?: string;
  durationMs?: number;
  promptTokens?: number;
  elapsedMs?: number;
  residentModels?: string[];
  timestamp: string;
}

/**
 * Process-wide singleton holder for model runtime state and lifecycle subscribers.
 */
const globalRuntime = global as unknown as {
  __autocoderModelRuntime?: {
    activeModel: string | null;
    loadedModels: Set<string>;
    state: ModelLifecycleState;
    activeGenerations: number;
    waiters: QueuedWaiter[];
    activeLifecycleOp: ModelLifecycleOperation | null;
    lifecycleWaiters: LifecycleWaiter[];
    pullPromises: Map<string, Promise<{ installed: boolean; downloaded: boolean; installedModels?: string[] }>>;
    prewarmPromises: Map<string, Promise<boolean>>;
    prewarmedModels: Set<string>;
    prewarmCount: number;
    modelReloadCount: number;
    lastCoResidencySafe: boolean;
    failedEvictions: string[];
    lastResidencySyncAt: number | null;
    lastError: string | null;
    lastActivityAt: number | null;
  };
  __autocoderModelLifecycleListeners?: Set<(evt: ModelResidencyLifecycleEvent) => void>;
};

/**
 * Registers a listener for model residency lifecycle events and returns an unsubscribe handle.
 */
export function subscribeModelResidencyEvents(
  listener: (evt: ModelResidencyLifecycleEvent) => void
): () => void {
  if (!globalRuntime.__autocoderModelLifecycleListeners) {
    globalRuntime.__autocoderModelLifecycleListeners = new Set();
  }
  globalRuntime.__autocoderModelLifecycleListeners.add(listener);
  return () => {
    globalRuntime.__autocoderModelLifecycleListeners?.delete(listener);
  };
}

/**
 * Broadcasts a timestamped model residency event to all active subscribers without throwing.
 */
export function emitModelResidencyEvent(evt: Omit<ModelResidencyLifecycleEvent, 'timestamp'>): void {
  const listeners = globalRuntime.__autocoderModelLifecycleListeners;
  if (!listeners || listeners.size === 0) return;
  const full: ModelResidencyLifecycleEvent = {
    ...evt,
    timestamp: new Date().toISOString(),
  };
  for (const listener of Array.from(listeners)) {
    try {
      listener(full);
    } catch {
      // Never propagate UI/subscriber errors into inference scheduling
    }
  }
}

/**
 * Lazily initializes and normalizes the shared in-memory model runtime state.
 */
function getState() {
  if (!globalRuntime.__autocoderModelRuntime) {
    globalRuntime.__autocoderModelRuntime = {
      activeModel: null,
      loadedModels: new Set(),
      state: 'UNLOADED',
      activeGenerations: 0,
      waiters: [],
      activeLifecycleOp: null,
      lifecycleWaiters: [],
      pullPromises: new Map(),
      prewarmPromises: new Map(),
      prewarmedModels: new Set(),
      prewarmCount: 0,
      modelReloadCount: 0,
      lastCoResidencySafe: true,
      failedEvictions: [],
      lastResidencySyncAt: null,
      lastError: null,
      lastActivityAt: null,
    };
  }
  const st = globalRuntime.__autocoderModelRuntime;
  if (!Array.isArray(st.failedEvictions)) st.failedEvictions = [];
  if (typeof st.lastCoResidencySafe !== 'boolean') st.lastCoResidencySafe = true;
  if (st.lastResidencySyncAt === undefined) st.lastResidencySyncAt = null;
  if (st.activeLifecycleOp === undefined) st.activeLifecycleOp = null;
  if (!Array.isArray(st.lifecycleWaiters)) st.lifecycleWaiters = [];
  return st;
}

/**
 * Grants the next pending lifecycle mutation lease once all active generations drain.
 */
function drainLifecycleQueue() {
  const s = getState();
  if (s.activeLifecycleOp !== null || s.activeGenerations > 0) return;

  while (s.lifecycleWaiters.length > 0) {
    const next = s.lifecycleWaiters.shift()!;
    if (next.signal?.aborted) {
      next.reject(new Error(`Model lifecycle operation "${next.operation}" aborted while waiting for lease.`));
      continue;
    }
    s.activeLifecycleOp = next.operation;
    next.resolve();
    return;
  }
}

/**
 * Acquires a process-wide exclusive lease for mutating Ollama model state
 * (`PREWARM`, `PULL`, `EVICT`, `LOAD`), coordinated directly with
 * {@link scheduleModelExecution} so no generation overlaps a lifecycle mutation.
 */
export async function withModelLifecycleLease<T>(
  operation: ModelLifecycleOperation,
  fn: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const s = getState();
  const cfg = getPerformanceConfig();

  if (signal?.aborted) {
    throw new Error(`Model lifecycle operation "${operation}" aborted before acquiring lease.`);
  }

  if (s.activeLifecycleOp === null && s.activeGenerations === 0 && s.lifecycleWaiters.length === 0) {
    s.activeLifecycleOp = operation;
  } else {
    if (s.lifecycleWaiters.length >= cfg.maxQueueDepth) {
      throw new Error(
        `Model lifecycle queue full (${s.lifecycleWaiters.length}/${cfg.maxQueueDepth}) for "${operation}".`
      );
    }

    await new Promise<void>((resolve, reject) => {
      const waiter: LifecycleWaiter = {
        operation,
        signal,
        resolve: () => {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          resolve();
        },
        reject: (err) => {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      };

      const onAbort = () => {
        const idx = s.lifecycleWaiters.indexOf(waiter);
        if (idx !== -1) {
          s.lifecycleWaiters.splice(idx, 1);
          reject(new Error(`Model lifecycle operation "${operation}" aborted while waiting for lease.`));
        }
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      s.lifecycleWaiters.push(waiter);
    });
  }

  try {
    return await fn();
  } finally {
    s.activeLifecycleOp = null;
    drainLifecycleQueue();
    drainQueue();
  }
}

/**
 * Dispatches queued waiters up to `maxConcurrentGenerations` in priority order,
 * rejecting any waiters whose `AbortSignal` fired while queued.
 */
function drainQueue() {
  const s = getState();
  const cfg = getPerformanceConfig();

  // Do not start new generations while a lifecycle mutation holds the lease or is queued next.
  if (s.activeLifecycleOp !== null) return;
  if (s.activeGenerations === 0 && s.lifecycleWaiters.length > 0) {
    drainLifecycleQueue();
    if (s.activeLifecycleOp !== null) return;
  }

  while (s.activeGenerations < cfg.maxConcurrentGenerations && s.waiters.length > 0) {
    // Pick highest-priority non-aborted waiter (FIFO within priority)
    let bestIdx = 0;
    for (let i = 1; i < s.waiters.length; i++) {
      if (PRIORITY_WEIGHT[s.waiters[i].priority] > PRIORITY_WEIGHT[s.waiters[bestIdx].priority]) {
        bestIdx = i;
      }
    }
    const next = s.waiters.splice(bestIdx, 1)[0];
    setActiveQueueDepth(s.waiters.length);

    if (next.signal?.aborted) {
      next.reject(new Error(`Task aborted while waiting in model queue for ${next.agentName}.`));
      continue;
    }

    s.activeGenerations++;
    s.state = 'BUSY';
    s.lastActivityAt = Date.now();
    next.resolve();
  }

  if (s.activeGenerations === 0 && s.waiters.length === 0) {
    s.state = s.loadedModels.size > 0 ? 'LOADED' : 'UNLOADED';
  }
}

/**
 * Section 6 & 14: Acquires exclusive or bounded-concurrent capacity on the shared local model runtime.
 * - Tracks single loaded model (detects & counts reloads if switched).
 * - Enforces maxConcurrentGenerations (default 1 on 16GB CPU-only).
 * - Enforces bounded maxQueueDepth (default 11).
 * - Rejects cleanly if aborted or under severe swap/memory exhaustion when queue has backlog.
 */
export async function scheduleModelExecution<T>(
  params: {
    modelName: string;
    agentName: string;
    correlationId?: string;
    priority?: TaskPriority;
    signal?: AbortSignal;
  },
  fn: () => Promise<T>
): Promise<T> {
  const s = getState();
  const cfg = getPerformanceConfig();
  const priority = params.priority || 'NORMAL';

  if (params.signal?.aborted) {
    throw new Error(`Execution aborted before acquiring model slot (${params.agentName}).`);
  }

  // Track model switches / reload overhead on single-model runtime
  if (s.activeModel && s.activeModel !== params.modelName && cfg.maxLoadedModels <= 1) {
    s.state = 'EVICTION_PENDING';
    s.loadedModels.delete(s.activeModel);
    s.modelReloadCount++;
    recordModelReload();
  }

  // Memory backpressure check under severe pressure when queue is active
  const resources = sampleHostResources(cfg.memoryPressureThreshold);
  if (resources.memoryPressure && s.waiters.length >= cfg.maxQueueDepth) {
    throw new Error(
      `Resource Backpressure: RAM usage ${(resources.ramUsedRatio * 100).toFixed(1)}% with queue full (${s.waiters.length}/${cfg.maxQueueDepth}).`
    );
  }

  markTraceTimestamp(params.correlationId, 'modelRequestSubmittedAt');

  // Acquire concurrency permit (blocked while any lifecycle mutation owns the lease)
  if (s.activeLifecycleOp === null && s.activeGenerations < cfg.maxConcurrentGenerations) {
    s.activeGenerations++;
    s.activeModel = params.modelName;
    s.loadedModels.add(params.modelName);
    s.state = 'BUSY';
    s.lastActivityAt = Date.now();
  } else {
    if (s.waiters.length >= cfg.maxQueueDepth) {
      throw new Error(
        `Model Queue Full: ${s.waiters.length}/${cfg.maxQueueDepth} tasks pending for ${params.modelName}.`
      );
    }

    await new Promise<void>((resolve, reject) => {
      const waiterId = `${params.agentName}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const waiter: QueuedWaiter = {
        id: waiterId,
        agentName: params.agentName,
        modelName: params.modelName,
        priority,
        enqueuedAt: Date.now(),
        signal: params.signal,
        resolve: () => {
          if (params.signal && onAbort) {
            params.signal.removeEventListener('abort', onAbort);
          }
          resolve();
        },
        reject: (err) => {
          if (params.signal && onAbort) {
            params.signal.removeEventListener('abort', onAbort);
          }
          reject(err);
        },
      };

      const onAbort = () => {
        const idx = s.waiters.findIndex((w) => w.id === waiterId);
        if (idx !== -1) {
          s.waiters.splice(idx, 1);
          setActiveQueueDepth(s.waiters.length);
          reject(new Error(`Aborted while waiting in queue for ${params.modelName}.`));
        }
      };

      if (params.signal) {
        params.signal.addEventListener('abort', onAbort, { once: true });
      }

      s.waiters.push(waiter);
      setActiveQueueDepth(s.waiters.length);
    });

    s.activeModel = params.modelName;
    s.loadedModels.add(params.modelName);
  }

  markTraceTimestamp(params.correlationId, 'modelExecutionStartedAt');

  try {
    const out = await fn();
    s.lastError = null;
    s.loadedModels.add(params.modelName);
    return out;
  } catch (err: unknown) {
    s.lastError = err instanceof Error ? err.message : String(err);
    s.state = 'ERROR';
    throw err;
  } finally {
    s.activeGenerations = Math.max(0, s.activeGenerations - 1);
    s.lastActivityAt = Date.now();
    drainLifecycleQueue();
    drainQueue();
  }
}

/**
 * Minimal subset of Fetch `Response` required by runtime HTTP helpers and test mocks.
 */
export interface FetchResponseLike {
  ok?: boolean;
  status?: number;
  body?: ReadableStream<Uint8Array> | null;
  json: () => Promise<unknown>;
  text?: () => Promise<string>;
}

/**
 * Dependency-injectable `fetch` signature for Ollama control and testing.
 */
export type FetchLike = (input: string, init?: RequestInit) => Promise<FetchResponseLike>;

/**
 * Live model residency record parsed from Ollama's `/api/ps` endpoint.
 */
export interface ResidentOllamaModel {
  name: string;
  sizeBytes?: number;
  contextLength?: number;
  expiresAt?: string;
}

/**
 * Section 14: Inspects live Ollama `/api/ps` process residency cleanly.
 */
export async function inspectOllamaResidency(
  host: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike
): Promise<ResidentOllamaModel[]> {
  try {
    const res = await fetchImpl(`${host}/api/ps`, {
      method: 'GET',
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    if (!res?.ok) return [];
    const data = (await res.json()) as { models?: Array<Record<string, unknown>> };
    const models = Array.isArray(data?.models) ? data.models : [];
    const parsed = models.map((m) => ({
      name: String(m.name || m.model || ''),
      sizeBytes: typeof m.size === 'number' ? m.size : undefined,
      contextLength: typeof m.context_length === 'number' ? m.context_length : undefined,
      expiresAt: typeof m.expires_at === 'string' ? m.expires_at : undefined,
    }));
    const s = getState();
    s.loadedModels = new Set(parsed.map((m) => m.name).filter(Boolean));
    s.lastResidencySyncAt = Date.now();
    return parsed;
  } catch {
    return [];
  }
}

/**
 * Checks whether `modelName` matches an installed Ollama tag exactly or by base name
 * when no explicit `:tag` suffix was provided.
 */
export function isOllamaModelInstalled(modelName: string, installedModels?: string[]): boolean {
  if (!installedModels || installedModels.length === 0) return false;
  return installedModels.some(
    (m) => m === modelName || (m.split(':')[0] === modelName && !modelName.includes(':'))
  );
}

/**
 * Estimates resident RAM needed for an Ollama model tag based on parameter size heuristics (CPU-only safe).
 */
export function estimateModelMemoryMb(modelName: string): number {
  const lower = String(modelName || '').toLowerCase();
  if (/3[02]b|34b|70b/.test(lower)) return 19500;
  if (/1[45]b/.test(lower)) return 10000;
  if (/12b|11b|9b/.test(lower)) return 8500;
  if (/[78]b/.test(lower)) return 5200;
  if (/[34]b/.test(lower)) return 2600;
  if (/1\.?5b|360m|500m/.test(lower)) return 1200;
  return 6500;
}

/**
 * Prevents swap thrashing when switching up to larger models (e.g. 7B/14B -> 30B) by unloading other
 * idle resident Ollama models via keep_alive=0 if available host RAM falls below model size + buffer.
 */
export async function evictOtherModelsIfLowRam(params: {
  host: string;
  targetModel: string;
  targetCtxTokens?: number;
  safetyBufferMb?: number;
  maxRamBudgetMb?: number;
  hostSwapUsedMb?: number;
  swapPressureThresholdMb?: number;
  allowDuringSlotPreparation?: boolean;
  fetchImpl?: FetchLike;
}): Promise<{
  evictedModels: string[];
  failedEvictions: string[];
  keptModels: string[];
  coResidentSafe: boolean;
  availableMbBefore: number;
  requiredMb: number;
  ramCeilingMb: number;
}> {
  const cfg = getPerformanceConfig();
  const {
    host,
    targetModel,
    targetCtxTokens = cfg.defaultContextTokens,
    safetyBufferMb = 2000,
    maxRamBudgetMb = cfg.maxRamBudgetMb,
    hostSwapUsedMb,
    swapPressureThresholdMb = 4096,
    allowDuringSlotPreparation = false,
    fetchImpl = fetch as unknown as FetchLike,
  } = params;
  const s = getState();
  const resInfo = sampleHostResources();
  const weightEstimateMb = estimateModelMemoryMb(targetModel);
  const kvOverheadMb = estimateKvCacheMb(targetModel, targetCtxTokens);
  const requiredMb = weightEstimateMb + Math.max(0, kvOverheadMb - 400);
  const evictedModels: string[] = [];
  const failedEvictions: string[] = [];

  const maxAllowedActive = allowDuringSlotPreparation ? 1 : 0;
  if (!host || s.activeGenerations > maxAllowedActive) {
    s.lastCoResidencySafe = false;
    return {
      evictedModels,
      failedEvictions,
      keptModels: Array.from(s.loadedModels),
      coResidentSafe: false,
      availableMbBefore: resInfo.ramAvailableMb,
      requiredMb,
      ramCeilingMb: maxRamBudgetMb,
    };
  }

  const resident = await inspectOllamaResidency(host, fetchImpl);
  const others = resident.filter((r) => r.name && r.name !== targetModel);
  if (others.length === 0) {
    s.failedEvictions = [];
    s.lastCoResidencySafe = true;
    return {
      evictedModels,
      failedEvictions,
      keptModels: resident.map((r) => r.name).filter(Boolean),
      coResidentSafe: true,
      availableMbBefore: resInfo.ramAvailableMb,
      requiredMb,
      ramCeilingMb: maxRamBudgetMb,
    };
  }

  const alreadyResident = resident.some((r) => r.name === targetModel);
  const modelMb = (r: ResidentOllamaModel) => {
    if (r.sizeBytes && r.sizeBytes > 0) return Math.round(r.sizeBytes / (1024 * 1024));
    const base = estimateModelMemoryMb(r.name);
    return r.contextLength ? base + estimateKvCacheMb(r.name, r.contextLength) : base;
  };
  const residentOthersMb = others.reduce((sum, r) => sum + modelMb(r), 0);
  const coResidentLimit = Math.max(cfg.maxLoadedModels || 1, cfg.maxCoResidentModels || 1);
  const reserveHeadroomMb = alreadyResident ? 0 : 1536;
  const exceedsBudgetCap = residentOthersMb + requiredMb + reserveHeadroomMb > maxRamBudgetMb;
  const exceedsCountCap = others.length + 1 > coResidentLimit;
  const lowHostRam = resInfo.ramAvailableMb < (alreadyResident ? safetyBufferMb : requiredMb + safetyBufferMb);
  const swapUsed = hostSwapUsedMb ?? resInfo.swapUsedMb ?? 0;
  const highSwapPressure = swapUsed > swapPressureThresholdMb;

  if (!exceedsBudgetCap && !exceedsCountCap && !lowHostRam && !highSwapPressure) {
    s.failedEvictions = [];
    s.lastCoResidencySafe = true;
    return {
      evictedModels,
      failedEvictions,
      keptModels: resident.map((r) => r.name).filter(Boolean),
      coResidentSafe: true,
      availableMbBefore: resInfo.ramAvailableMb,
      requiredMb,
      ramCeilingMb: maxRamBudgetMb,
    };
  }

  // Selective eviction: drop heaviest / excess idle models first so small fast models (e.g. 7B)
  // can stay co-resident with 14B ONLY when actual /api/ps sizes, KV cache, and free host RAM permit.
  const sortedOthers = [...others].sort((a, b) => modelMb(b) - modelMb(a));
  const evictTargets: ResidentOllamaModel[] = [];
  let projectedOthersMb = residentOthersMb;
  let projectedOthersCount = others.length;
  let projectedFreeRamMb = resInfo.ramAvailableMb;

  for (const candidate of sortedOthers) {
    const overBudget = projectedOthersMb + requiredMb + reserveHeadroomMb > maxRamBudgetMb;
    const overCount = projectedOthersCount + 1 > coResidentLimit;
    const stillLowRam = projectedFreeRamMb < (alreadyResident ? safetyBufferMb : requiredMb + safetyBufferMb);
    const stillHighSwap = highSwapPressure && projectedOthersCount > 0;
    if (!overBudget && !overCount && !stillLowRam && !stillHighSwap) break;
    const mb = modelMb(candidate);
    evictTargets.push(candidate);
    projectedOthersMb = Math.max(0, projectedOthersMb - mb);
    projectedOthersCount = Math.max(0, projectedOthersCount - 1);
    projectedFreeRamMb += mb;
  }

  s.state = 'EVICTION_PENDING';
  const keptModels: string[] = [
    ...(alreadyResident ? [targetModel] : []),
    ...others
      .filter((o) => !evictTargets.some((t) => t.name === o.name))
      .map((o) => o.name),
  ];

  // Flush excess models in parallel so RAM/swap frees in a single round-trip.
  await Promise.all(
    evictTargets.map(async (other) => {
      emitModelResidencyEvent({
        phase: 'unloading',
        model: other.name,
        targetModel,
        reason: `Freeing RAM/VRAM before loading "${targetModel}" (free ${resInfo.ramAvailableMb}MB, swap ${swapUsed}MB)`,
      });
      try {
        const evictRes = await fetchImpl(`${host}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: other.name,
            prompt: '',
            keep_alive: 0,
            stream: false,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (!evictRes?.ok) {
          failedEvictions.push(other.name);
          keptModels.push(other.name);
          emitModelResidencyEvent({
            phase: 'evict_failed',
            model: other.name,
            targetModel,
            reason: `Eviction HTTP ${evictRes?.status ?? 'error'}`,
          });
          return;
        }
        evictedModels.push(other.name);
        s.loadedModels.delete(other.name);
        for (const cachedKey of Array.from(s.prewarmedModels)) {
          if (cachedKey.endsWith(`::${other.name}`)) {
            s.prewarmedModels.delete(cachedKey);
          }
        }
        if (s.activeModel === other.name) s.activeModel = null;
        s.modelReloadCount++;
        recordModelReload();
        emitModelResidencyEvent({
          phase: 'unloaded',
          model: other.name,
          targetModel,
          residentModels: Array.from(s.loadedModels),
          reason: `Unloaded idle model "${other.name}" for "${targetModel}"`,
        });
        console.log(
          `[ModelRuntime] Pre-evicted "${other.name}" (resident ${residentOthersMb}MB + ${requiredMb}MB, cap ${maxRamBudgetMb}MB, free ${resInfo.ramAvailableMb}MB for "${targetModel}").`
        );
      } catch {
        failedEvictions.push(other.name);
        keptModels.push(other.name);
        emitModelResidencyEvent({
          phase: 'evict_failed',
          model: other.name,
          targetModel,
          reason: `Eviction request failed for "${other.name}"`,
        });
      }
    })
  );
  const coResidentSafe =
    failedEvictions.length === 0 &&
    projectedOthersMb + requiredMb + reserveHeadroomMb <= maxRamBudgetMb;
  s.failedEvictions = failedEvictions;
  s.lastCoResidencySafe = coResidentSafe;
  s.state = s.loadedModels.size > 0 ? 'LOADED' : 'UNLOADED';
  return {
    evictedModels,
    failedEvictions,
    keptModels: Array.from(new Set(alreadyResident ? [targetModel, ...keptModels] : keptModels)),
    coResidentSafe,
    availableMbBefore: resInfo.ramAvailableMb,
    requiredMb,
    ramCeilingMb: maxRamBudgetMb,
  };
}

/**
 * Ensures an Ollama model is present locally; if missing, performs a single-flight `POST /api/pull`
 * to download it automatically rather than silently substituting a different model.
 */
export async function ensureOllamaModelInstalled(params: {
  host: string;
  modelName: string;
  installedModels?: string[];
  autoPull?: boolean;
  fetchImpl?: FetchLike;
  onStatus?: (status: string) => void;
  signal?: AbortSignal;
}): Promise<{ installed: boolean; downloaded: boolean; installedModels?: string[] }> {
  const { host, modelName, installedModels, fetchImpl = fetch as unknown as FetchLike, onStatus, signal } = params;
  const allowAutoPull =
    params.autoPull !== undefined
      ? params.autoPull
      : process.env.AUTOCODER_AUTO_PULL_MODELS !== 'false';

  if (installedModels && isOllamaModelInstalled(modelName, installedModels)) {
    return { installed: true, downloaded: false, installedModels };
  }

  const s = getState();
  const pullKey = `${host}::${modelName}`;
  const existingPull = s.pullPromises.get(pullKey);
  if (existingPull) {
    return existingPull;
  }

  const pullPromise = (async () => {
    try {
      let currentInstalled = installedModels;

      // Double-check live `/api/tags` if no explicit installedModels array was supplied
      if (!currentInstalled) {
        try {
          const tagsRes = await fetchImpl(`${host}/api/tags`, {
            method: 'GET',
            cache: 'no-store',
            signal: AbortSignal.timeout(4000),
          });
          if (tagsRes?.ok) {
            const tagsData = (await tagsRes.json()) as { models?: Array<{ name?: string }> };
            if (Array.isArray(tagsData?.models)) {
              currentInstalled = tagsData.models.map((m) => String(m.name || ''));
              if (isOllamaModelInstalled(modelName, currentInstalled)) {
                return { installed: true, downloaded: false, installedModels: currentInstalled };
              }
            }
          }
        } catch {
          // Proceed to pull attempt or surface error from pull endpoint cleanly
        }
      }

      if (!allowAutoPull) {
        throw new ModelRoutingError(
          `Configured model "${modelName}" is not installed on Ollama (installed: [${(currentInstalled || []).join(', ')}]). Auto-download is disabled and silent fallback is disabled.`
        );
      }

      s.state = 'LOADING';
      console.log(`[ModelRuntime] Model "${modelName}" not found locally on ${host}. Auto-downloading via /api/pull...`);
      onStatus?.(`Downloading Ollama model "${modelName}"...`);

      const timeoutSig = AbortSignal.timeout(1_800_000);
      const combinedSig =
        signal && typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, timeoutSig])
          : signal || timeoutSig;

      const pullRes = await fetchImpl(`${host}/api/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: modelName, model: modelName, stream: true }),
        signal: combinedSig,
      });

      if (!pullRes?.ok) {
        const errText = await pullRes?.text?.().catch(() => '') || '';
        throw new ModelRoutingError(
          `Auto-download failed for "${modelName}" (${pullRes?.status || 'network error'}): ${errText || 'Ollama /api/pull rejected request'}. Silent fallback is disabled.`
        );
      }

      if (pullRes.body && typeof pullRes.body.getReader === 'function') {
        const reader = pullRes.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let lastPctLogged = -1;

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            let parsed: { error?: string; completed?: number; total?: number; status?: string };
            try {
              parsed = JSON.parse(trimmed) as { error?: string; completed?: number; total?: number; status?: string };
            } catch {
              continue;
            }
            if (parsed?.error) {
              throw new ModelRoutingError(
                `Auto-download failed for "${modelName}": ${parsed.error}. Silent fallback is disabled.`
              );
            }
            if (typeof parsed?.completed === 'number' && typeof parsed?.total === 'number' && parsed.total > 0) {
              const pct = Math.floor((parsed.completed / parsed.total) * 100);
              if (pct >= lastPctLogged + 10) {
                lastPctLogged = pct;
                onStatus?.(`Downloading "${modelName}": ${pct}%`);
              }
            } else if (parsed?.status) {
              onStatus?.(`Downloading "${modelName}": ${parsed.status}`);
            }
          }
        }
        if (buffer.trim()) {
          try {
            const parsed = JSON.parse(buffer.trim()) as { error?: string };
            if (parsed?.error) {
              throw new ModelRoutingError(
                `Auto-download failed for "${modelName}": ${parsed.error}. Silent fallback is disabled.`
              );
            }
          } catch (e: unknown) {
            if (e instanceof ModelRoutingError) throw e;
          }
        }
      } else if (typeof pullRes.json === 'function') {
        const data = (await pullRes.json().catch(() => null)) as { error?: string } | null;
        if (data?.error) {
          throw new ModelRoutingError(
            `Auto-download failed for "${modelName}": ${data.error}. Silent fallback is disabled.`
          );
        }
      }

      const nextInstalled = Array.from(new Set([...(currentInstalled || []), modelName]));
      s.loadedModels.add(modelName);
      s.lastError = null;
      if (s.activeGenerations === 0) s.state = 'LOADED';
      s.lastActivityAt = Date.now();
      console.log(`[ModelRuntime] Successfully downloaded Ollama model "${modelName}".`);
      return { installed: true, downloaded: true, installedModels: nextInstalled };
    } catch (err: unknown) {
      s.lastError = err instanceof Error ? err.message : String(err);
      s.state = 'ERROR';
      if (err instanceof ModelRoutingError) throw err;
      throw new ModelRoutingError(
        `Configured model "${modelName}" is not installed on Ollama and auto-download failed (${s.lastError}). Silent fallback is disabled.`
      );
    } finally {
      s.pullPromises.delete(pullKey);
    }
  })();

  s.pullPromises.set(pullKey, pullPromise);
  return pullPromise;
}

/**
 * Section 6 & 14: Single-flight model prewarming — checks `/api/ps` residency FIRST,
 * avoids redundant warm-up if already resident, and prevents duplicate loads under concurrency.
 */
export async function prewarmSharedModel(params: {
  modelName: string;
  host?: string;
  installedModels?: string[];
  autoDownload?: boolean;
  conversationId?: string;
  agentName?: string;
  neededContextTokens?: number;
  warmFn?: () => Promise<boolean>;
  fetchImpl?: FetchLike;
  throwOnFailure?: boolean;
}): Promise<boolean> {
  const cfg = getPerformanceConfig();
  if (!cfg.prewarmEnabled) return false;

  const s = getState();
  const key = `${params.host || 'local'}::${params.modelName}`;

  if (params.warmFn && s.prewarmedModels.has(key)) {
    return true;
  }

  const inflight = s.prewarmPromises.get(key);
  if (inflight) {
    return inflight;
  }

  if (s.state === 'UNLOADED') {
    s.state = 'LOADING';
  }

  const promise = (async () => {
    try {
      const fetchFn: FetchLike = params.fetchImpl || (fetch as unknown as FetchLike);

      // Section 14: Check live `/api/ps` first — skip warm-up if already resident!
      if (!params.warmFn && params.host) {
        const resident = await inspectOllamaResidency(params.host, fetchFn);
        const alreadyLoaded = resident.some((r) => r.name === params.modelName);
        if (alreadyLoaded) {
          s.activeModel = params.modelName;
          s.loadedModels.add(params.modelName);
          s.prewarmedModels.add(key);
          if (s.activeGenerations === 0) s.state = 'LOADED';
          s.lastActivityAt = Date.now();
          return true;
        }
      }

      let ok = true;
      if (params.warmFn) {
        ok = await params.warmFn();
      } else if (params.host) {
        if (params.autoDownload) {
          await ensureOllamaModelInstalled({
            host: params.host,
            modelName: params.modelName,
            installedModels: params.installedModels,
            fetchImpl: fetchFn,
          });
        }
        const hostSnap = sampleHostResources();
        const warmEnvelope = computeHardwareInferenceEnvelope({
          modelName: params.modelName,
          neededContextTokens: params.neededContextTokens ?? Math.max(cfg.defaultContextTokens, 6144),
          config: cfg,
          hostAvailableRamMb: hostSnap.ramAvailableMb,
          hostSwapUsedMb: hostSnap.swapUsedMb,
        });
        await evictOtherModelsIfLowRam({
          host: params.host,
          targetModel: params.modelName,
          targetCtxTokens: warmEnvelope.numCtx,
          hostSwapUsedMb: hostSnap.swapUsedMb,
          fetchImpl: fetchFn,
        });
        const warmStart = Date.now();
        emitModelResidencyEvent({
          phase: 'loading',
          model: params.modelName,
          agentName: params.agentName,
          conversationId: params.conversationId,
          targetModel: params.modelName,
          reason: `Prewarming "${params.modelName}" into RAM (ctx=${warmEnvelope.numCtx})`,
        });
        const res = await fetchFn(`${params.host}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: params.modelName,
            prompt: '',
            keep_alive: cfg.modelKeepAlive === '-1' ? -1 : cfg.modelKeepAlive,
            stream: false,
            options: {
              num_ctx: warmEnvelope.numCtx,
              num_thread: warmEnvelope.numThread,
              num_batch: warmEnvelope.numBatch,
              num_gpu: warmEnvelope.numGpu,
            },
          }),
          signal: AbortSignal.timeout(120_000),
        });
        ok = Boolean(res?.ok);
        if (ok) {
          emitModelResidencyEvent({
            phase: 'loaded',
            model: params.modelName,
            agentName: params.agentName,
            conversationId: params.conversationId,
            targetModel: params.modelName,
            durationMs: Date.now() - warmStart,
            residentModels: Array.from(new Set([...Array.from(s.loadedModels), params.modelName])),
          });
        } else {
          const errText = await res?.text?.().catch(() => '') || '';
          s.lastError = `Warm-up failed for "${params.modelName}": ${res?.status} ${errText}`;
        }
      }

      if (ok) {
        s.activeModel = params.modelName;
        s.loadedModels.add(params.modelName);
        s.prewarmedModels.add(key);
        s.prewarmCount++;
        if (s.activeGenerations === 0) s.state = 'LOADED';
        s.lastActivityAt = Date.now();
      } else {
        s.state = 'ERROR';
        if (params.throwOnFailure) {
          throw new Error(s.lastError || `Model warm-up failed for "${params.modelName}".`);
        }
      }
      return ok;
    } catch (err: unknown) {
      s.lastError = err instanceof Error ? err.message : String(err);
      s.state = 'ERROR';
      if (params.throwOnFailure) {
        throw err;
      }
      return false;
    } finally {
      s.prewarmPromises.delete(key);
    }
  })();

  s.prewarmPromises.set(key, promise);
  return promise;
}

/**
 * Evicts idle model safely (NEVER evicts while requests are active).
 */
export function requestSafeModelEviction(modelName?: string): { evicted: boolean; reason: string } {
  const s = getState();
  if (s.activeGenerations > 0) {
    s.state = 'EVICTION_PENDING';
    return { evicted: false, reason: `Cannot evict while ${s.activeGenerations} generation(s) are active.` };
  }
  const target = modelName || s.activeModel;
  if (target) {
    s.loadedModels.delete(target);
    if (s.activeModel === target) s.activeModel = null;
  }
  s.state = s.loadedModels.size > 0 ? 'LOADED' : 'UNLOADED';
  return { evicted: true, reason: 'Evicted safely while idle.' };
}

/**
 * Unloads all resident Ollama models (keep_alive: 0) when no generations are active
 * (e.g., on pipeline completion/failure/cancellation) so multi-GB models do not stay
 * pinned in RAM indefinitely.
 */
export async function unloadAllResidentModels(params: {
  host: string;
  conversationId?: string;
  fetchImpl?: FetchLike;
}): Promise<string[]> {
  const s = getState();
  if (!params.host || s.activeGenerations > 0) {
    return [];
  }
  const fetchFn: FetchLike = params.fetchImpl || (fetch as unknown as FetchLike);
  const resident = await inspectOllamaResidency(params.host, fetchFn);
  if (resident.length === 0) {
    return [];
  }

  const unloaded: string[] = [];
  await Promise.all(
    resident.map(async (r) => {
      if (!r.name) return;
      try {
        const res = await fetchFn(`${params.host}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: r.name,
            prompt: '',
            keep_alive: 0,
            stream: false,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (res?.ok) {
          unloaded.push(r.name);
          s.loadedModels.delete(r.name);
          for (const cachedKey of Array.from(s.prewarmedModels)) {
            if (cachedKey.endsWith(`::${r.name}`)) {
              s.prewarmedModels.delete(cachedKey);
            }
          }
          if (s.activeModel === r.name) s.activeModel = null;
          emitModelResidencyEvent({
            phase: 'unloaded',
            model: r.name,
            conversationId: params.conversationId,
            residentModels: Array.from(s.loadedModels),
            reason: 'Pipeline ended; released idle model from RAM',
          });
        }
      } catch {
        // Non-fatal teardown unload
      }
    })
  );

  s.state = s.loadedModels.size > 0 ? 'LOADED' : 'UNLOADED';
  return unloaded;
}

/**
 * Returns the current live snapshot of model residency, queue depth, and lifecycle state.
 */
export function getModelRuntimeSnapshot(): ModelRuntimeSnapshot {
  const s = getState();
  const cfg = getPerformanceConfig();
  return {
    activeModel: s.activeModel,
    loadedModels: Array.from(s.loadedModels),
    state: s.state,
    activeGenerations: s.activeGenerations,
    maxConcurrentGenerations: cfg.maxConcurrentGenerations,
    maxLoadedModels: cfg.maxLoadedModels,
    maxCoResidentModels: cfg.maxCoResidentModels,
    lastCoResidencySafe: s.lastCoResidencySafe ?? true,
    failedEvictions: Array.isArray(s.failedEvictions) ? [...s.failedEvictions] : [],
    lastResidencySyncAt: s.lastResidencySyncAt ? new Date(s.lastResidencySyncAt).toISOString() : null,
    queueDepth: s.waiters.length,
    maxQueueDepth: cfg.maxQueueDepth,
    prewarmedModels: Array.from(s.prewarmedModels),
    prewarmCount: s.prewarmCount,
    modelReloadCount: s.modelReloadCount,
    lastError: s.lastError,
    lastActivityAt: s.lastActivityAt ? new Date(s.lastActivityAt).toISOString() : null,
  };
}

/**
 * Resets global model runtime state and active queue depth gauge for unit tests.
 */
export function resetModelRuntimeForTests(): void {
  globalRuntime.__autocoderModelRuntime = undefined;
  setActiveQueueDepth(0);
}

/**
 * Coordinates pre-stage residency checks, idle-model eviction, fresh `/api/ps`
 * confirmation, and RAM/swap safety verification under the shared lifecycle lease.
 *
 * Refuses to report `ready: true` if an eviction failed or the target model plus KV
 * budget cannot safely fit within `maxRamBudgetMb`.
 */
export async function prepareModelForStage(params: {
  host: string;
  targetModel: string;
  targetContextTokens: number;
  maxRamBudgetMb: number;
  signal?: AbortSignal;
  fetchImpl?: FetchLike;
}): Promise<{
  ready: boolean;
  residentModels: string[];
  evictedModels: string[];
  failedEvictions: string[];
  availableRamMb: number;
  reason?: string;
}> {
  const fetchFn = params.fetchImpl || (fetch as unknown as FetchLike);
  return withModelLifecycleLease(
    'LOAD',
    async () => {
      const initialResident = await inspectOllamaResidency(params.host, fetchFn);
      const initialNames = initialResident.map((m) => m.name).filter(Boolean);
      const hostSnap = sampleHostResources();

      const evictResult = await evictOtherModelsIfLowRam({
        host: params.host,
        targetModel: params.targetModel,
        targetCtxTokens: params.targetContextTokens,
        maxRamBudgetMb: params.maxRamBudgetMb,
        hostSwapUsedMb: hostSnap.swapUsedMb,
        fetchImpl: fetchFn,
      });

      // Re-inspect live /api/ps to confirm any requested unload actually completed.
      const afterResident = await inspectOllamaResidency(params.host, fetchFn);
      const afterNames = afterResident.map((m) => m.name).filter(Boolean);
      const afterSnap = sampleHostResources();

      const weightMb = estimateModelMemoryMb(params.targetModel);
      const kvMb = estimateKvCacheMb(params.targetModel, params.targetContextTokens);
      const requiredMb = weightMb + kvMb;

      if (evictResult.failedEvictions.length > 0) {
        return {
          ready: false,
          residentModels: afterNames,
          evictedModels: evictResult.evictedModels,
          failedEvictions: evictResult.failedEvictions,
          availableRamMb: afterSnap.ramAvailableMb,
          reason: `Failed to evict resident model(s): ${evictResult.failedEvictions.join(', ')}`,
        };
      }

      const alreadyLoaded = afterNames.includes(params.targetModel);
      if (!alreadyLoaded && requiredMb > params.maxRamBudgetMb) {
        return {
          ready: false,
          residentModels: afterNames,
          evictedModels: evictResult.evictedModels,
          failedEvictions: [],
          availableRamMb: afterSnap.ramAvailableMb,
          reason: `Target model "${params.targetModel}" requires ~${requiredMb}MB, exceeding budget ${params.maxRamBudgetMb}MB.`,
        };
      }

      return {
        ready: true,
        residentModels: afterNames.length > 0 ? afterNames : initialNames,
        evictedModels: evictResult.evictedModels,
        failedEvictions: [],
        availableRamMb: afterSnap.ramAvailableMb,
      };
    },
    params.signal
  );
}
