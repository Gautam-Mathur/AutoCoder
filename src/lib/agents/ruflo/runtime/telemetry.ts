/**
 * @fileoverview In-memory execution latency telemetry, cache hit/miss accounting,
 * and percentile aggregation for Ruflo agent tasks and model invocations.
 * Maintains a bounded ring buffer of traces across hot module reloads.
 */

import crypto from 'crypto';
import { sampleHostResources, type HostResourceSnapshot } from './perf-config';

/**
 * High-resolution `performance.now()` timestamps marking lifecycle milestones of an agent execution.
 */
export interface ExecutionTraceTimestamps {
  taskReceivedAt?: number;
  agentSelectedAt?: number;
  agentActivatedAt?: number;
  contextRetrievalStartAt?: number;
  contextRetrievalEndAt?: number;
  contextCompilationEndAt?: number;
  contextValidationStartAt?: number;
  contextValidationEndAt?: number;
  promptConstructionEndAt?: number;
  modelRequestSubmittedAt?: number;
  modelExecutionStartedAt?: number;
  headersReceivedAt?: number;
  firstTokenAt?: number;
  firstMeaningfulActionAt?: number;
  toolExecutionCompletedAt?: number;
  artifactPersistedAt?: number;
  validationCompletedAt?: number;
  completedAt?: number;
}

/**
 * Full latency, token throughput, and cache-hit record for a single correlated execution trace.
 */
export interface ExecutionLatencyMetrics {
  correlationId: string;
  conversationId?: string;
  pipelineRunId?: string;
  mode: 'EXECUTION';
  agentName: string;
  stageName?: string;
  targetFile?: string;
  model?: string;
  modelTier?: string | null;
  contextHash?: string;
  /** 16-char SHA-256 hash of the static RAID+ system prefix for KV-cache telemetry. */
  systemPrefixHash?: string;
  modelWasResident?: boolean;
  failureReason?: string;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  timestamps: ExecutionTraceTimestamps;
  durations: {
    agentActivationMs: number | null;
    contextRetrievalMs: number | null;
    contextCompilationMs: number | null;
    contextValidationMs: number | null;
    promptConstructionMs: number | null;
    modelQueueMs: number | null;
    modelLoadMs: number | null;
    timeToHeadersMs: number | null;
    promptPrefillMs: number | null;
    ttftMs: number | null;
    generationMs: number | null;
    toolMs: number;
    validationMs: number;
    totalTaskMs: number | null;
  };
  tokens: {
    estimatedInputTokens: number;
    promptTokens: number;
    generatedTokens: number;
    tokenEstimationError: number | null;
    tokensPerSec: number | null;
    contextCacheHit: boolean;
    retrievalCacheHit: boolean;
  };
}

/**
 * Summary distribution statistics (p50, p90, p95, max) for a numeric telemetry metric.
 */
export interface TelemetryPercentileStats {
  count: number;
  p50: number | null;
  p90: number | null;
  p95: number | null;
  max: number | null;
}

/**
 * Aggregated runtime telemetry report combining cache counters, queue depth,
 * host resource telemetry, latency percentiles, and recent execution traces.
 */
export interface TelemetrySummary {
  totalTraces: number;
  completedTraces: number;
  failedTraces: number;
  cacheHits: number;
  cacheMisses: number;
  cacheHitRate: number;
  cacheInvalidations: number;
  modelReloadCount: number;
  activeQueueDepth: number;
  hardware: HostResourceSnapshot;
  percentiles: {
    agentActivationMs: TelemetryPercentileStats;
    contextCompilationMs: TelemetryPercentileStats;
    promptConstructionMs: TelemetryPercentileStats;
    modelQueueMs: TelemetryPercentileStats;
    ttftMs: TelemetryPercentileStats;
    firstMeaningfulActionMs: TelemetryPercentileStats;
    totalTaskMs: TelemetryPercentileStats;
    tokensPerSec: TelemetryPercentileStats;
  };
  recentTraces: ExecutionLatencyMetrics[];
}

/** Maximum number of completed/active execution traces retained in memory. */
const MAX_STORED_TRACES = 250;

/** Process-wide telemetry singleton stored on `global` across module reloads. */
const globalTelemetry = global as unknown as {
  __autocoderTelemetryState?: {
    traces: Map<string, ExecutionLatencyMetrics>;
    traceOrder: string[];
    cacheHits: number;
    cacheMisses: number;
    cacheInvalidations: number;
    modelReloadCount: number;
    activeQueueDepth: number;
  };
};

/**
 * Lazily initializes and returns the global telemetry state store.
 */
function getTelemetryState() {
  if (!globalTelemetry.__autocoderTelemetryState) {
    globalTelemetry.__autocoderTelemetryState = {
      traces: new Map(),
      traceOrder: [],
      cacheHits: 0,
      cacheMisses: 0,
      cacheInvalidations: 0,
      modelReloadCount: 0,
      activeQueueDepth: 0,
    };
  }
  return globalTelemetry.__autocoderTelemetryState;
}

/**
 * Computes a non-negative rounded millisecond delta between two timestamps, or `null` if incomplete.
 */
function diffMs(start?: number, end?: number): number | null {
  if (typeof start !== 'number' || typeof end !== 'number') return null;
  return Math.max(0, Math.round(end - start));
}

/**
 * Re-evaluates derived stage durations from the currently recorded timestamps on `trace`.
 */
function recomputeDurations(trace: ExecutionLatencyMetrics) {
  const t = trace.timestamps;
  trace.durations.agentActivationMs = diffMs(t.taskReceivedAt, t.agentActivatedAt);
  trace.durations.contextRetrievalMs = diffMs(t.contextRetrievalStartAt, t.contextRetrievalEndAt);
  trace.durations.contextCompilationMs = diffMs(
    t.contextRetrievalStartAt ?? t.agentActivatedAt,
    t.contextCompilationEndAt
  );
  trace.durations.contextValidationMs = diffMs(
    t.contextValidationStartAt,
    t.contextValidationEndAt
  );
  trace.durations.promptConstructionMs = diffMs(
    t.contextCompilationEndAt ?? t.agentActivatedAt,
    t.promptConstructionEndAt
  );
  trace.durations.modelQueueMs = diffMs(t.modelRequestSubmittedAt, t.modelExecutionStartedAt);
  trace.durations.timeToHeadersMs = diffMs(
    t.modelExecutionStartedAt ?? t.modelRequestSubmittedAt,
    t.headersReceivedAt
  );
  trace.durations.ttftMs = diffMs(
    t.modelExecutionStartedAt ?? t.modelRequestSubmittedAt,
    t.firstTokenAt
  );
  if (trace.durations.generationMs === null && t.firstTokenAt && t.completedAt) {
    trace.durations.generationMs = diffMs(t.firstTokenAt, t.completedAt);
  }
  trace.durations.totalTaskMs = diffMs(
    t.taskReceivedAt ?? t.agentActivatedAt,
    t.completedAt
  );
}

/**
 * Creates and registers a new `ExecutionLatencyMetrics` trace, evicting the oldest trace
 * once `MAX_STORED_TRACES` is exceeded.
 */
export function startExecutionTrace(params: {
  agentName: string;
  conversationId?: string;
  pipelineRunId?: string;
  mode?: 'EXECUTION';
  stageName?: string;
  targetFile?: string;
  correlationId?: string;
  modelTier?: string | null;
}): ExecutionLatencyMetrics {
  const state = getTelemetryState();
  const now = performance.now();
  const correlationId =
    params.correlationId || `corr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

  const trace: ExecutionLatencyMetrics = {
    correlationId,
    conversationId: params.conversationId,
    pipelineRunId: params.pipelineRunId,
    mode: params.mode || 'EXECUTION',
    agentName: params.agentName,
    stageName: params.stageName || params.agentName,
    targetFile: params.targetFile,
    modelTier: params.modelTier ?? null,
    status: 'RUNNING',
    timestamps: {
      taskReceivedAt: now,
      agentSelectedAt: now,
      agentActivatedAt: now,
    },
    durations: {
      agentActivationMs: 0,
      contextRetrievalMs: null,
      contextCompilationMs: null,
      contextValidationMs: null,
      promptConstructionMs: null,
      modelQueueMs: null,
      modelLoadMs: null,
      timeToHeadersMs: null,
      promptPrefillMs: null,
      ttftMs: null,
      generationMs: null,
      toolMs: 0,
      validationMs: 0,
      totalTaskMs: null,
    },
    tokens: {
      estimatedInputTokens: 0,
      promptTokens: 0,
      generatedTokens: 0,
      tokenEstimationError: null,
      tokensPerSec: null,
      contextCacheHit: false,
      retrievalCacheHit: false,
    },
  };

  state.traces.set(correlationId, trace);
  state.traceOrder.push(correlationId);
  // Bounded FIFO eviction to cap memory overhead
  while (state.traceOrder.length > MAX_STORED_TRACES) {
    const oldest = state.traceOrder.shift();
    if (oldest) state.traces.delete(oldest);
  }

  return trace;
}

/**
 * Records a timestamp milestone (write-once per field) and updates derived durations.
 */
export function markTraceTimestamp(
  correlationId: string | undefined,
  field: keyof ExecutionTraceTimestamps,
  now: number = performance.now()
): void {
  if (!correlationId) return;
  const trace = getTelemetryState().traces.get(correlationId);
  if (!trace) return;
  if (trace.timestamps[field] === undefined) {
    trace.timestamps[field] = now;
  }
  recomputeDurations(trace);
}

/**
 * Merges model metadata, token counts, cumulative tool/validation timings, and status
 * onto an existing trace, recalculating tokens/sec and stage durations.
 */
export function recordTraceMetrics(
  correlationId: string | undefined,
  patch: {
    model?: string;
    modelTier?: string | null;
    mode?: 'EXECUTION';
    contextHash?: string;
    systemPrefixHash?: string;
    modelWasResident?: boolean;
    failureReason?: string;
    status?: ExecutionLatencyMetrics['status'];
    modelLoadMs?: number | null;
    promptPrefillMs?: number | null;
    generationMs?: number | null;
    toolMsDelta?: number;
    validationMsDelta?: number;
    estimatedInputTokens?: number;
    promptTokens?: number;
    generatedTokens?: number;
    contextCacheHit?: boolean;
    retrievalCacheHit?: boolean;
  }
): void {
  if (!correlationId) return;
  const trace = getTelemetryState().traces.get(correlationId);
  if (!trace) return;

  if (patch.model) trace.model = patch.model;
  if (patch.modelTier !== undefined) trace.modelTier = patch.modelTier;
  if (patch.mode) trace.mode = patch.mode;
  if (patch.contextHash) trace.contextHash = patch.contextHash;
  if (patch.systemPrefixHash) trace.systemPrefixHash = patch.systemPrefixHash;
  if (typeof patch.modelWasResident === 'boolean') trace.modelWasResident = patch.modelWasResident;
  if (patch.failureReason) trace.failureReason = patch.failureReason;
  if (patch.status) trace.status = patch.status;
  if (typeof patch.modelLoadMs === 'number') {
    trace.durations.modelLoadMs = Math.round(patch.modelLoadMs);
  }
  if (typeof patch.promptPrefillMs === 'number') {
    trace.durations.promptPrefillMs = Math.round(patch.promptPrefillMs);
  }
  if (typeof patch.generationMs === 'number') {
    trace.durations.generationMs = Math.round(patch.generationMs);
  }
  if (typeof patch.toolMsDelta === 'number') {
    trace.durations.toolMs += Math.round(patch.toolMsDelta);
  }
  if (typeof patch.validationMsDelta === 'number') {
    trace.durations.validationMs += Math.round(patch.validationMsDelta);
  }
  if (typeof patch.estimatedInputTokens === 'number') {
    trace.tokens.estimatedInputTokens = patch.estimatedInputTokens;
  }
  if (typeof patch.promptTokens === 'number') {
    trace.tokens.promptTokens = patch.promptTokens;
    if (trace.tokens.estimatedInputTokens > 0) {
      trace.tokens.tokenEstimationError = patch.promptTokens - trace.tokens.estimatedInputTokens;
    }
  }
  if (typeof patch.generatedTokens === 'number') {
    trace.tokens.generatedTokens = patch.generatedTokens;
  }
  if (typeof patch.contextCacheHit === 'boolean') {
    trace.tokens.contextCacheHit = patch.contextCacheHit;
  }
  if (typeof patch.retrievalCacheHit === 'boolean') {
    trace.tokens.retrievalCacheHit = patch.retrievalCacheHit;
  }

  const genMs = trace.durations.generationMs;
  if (trace.tokens.generatedTokens > 0 && genMs && genMs > 0) {
    trace.tokens.tokensPerSec = Number((trace.tokens.generatedTokens / (genMs / 1000)).toFixed(2));
  }

  recomputeDurations(trace);
}

/**
 * Increments global cache hit, miss, or invalidation counters.
 */
export function recordCacheEvent(type: 'HIT' | 'MISS' | 'INVALIDATION'): void {
  const state = getTelemetryState();
  if (type === 'HIT') state.cacheHits++;
  else if (type === 'MISS') state.cacheMisses++;
  else state.cacheInvalidations++;
}

/**
 * Increments the counter tracking local model eviction/reload events.
 */
export function recordModelReload(): void {
  getTelemetryState().modelReloadCount++;
}

/**
 * Updates the gauge of currently queued model/worker tasks.
 */
export function setActiveQueueDepth(depth: number): void {
  getTelemetryState().activeQueueDepth = Math.max(0, depth);
}

/**
 * Looks up a single execution trace by its correlation ID.
 */
export function getExecutionTrace(correlationId: string): ExecutionLatencyMetrics | null {
  return getTelemetryState().traces.get(correlationId) || null;
}

/**
 * Computes p50, p90, p95, and max statistics over finite numeric samples.
 */
export function computePercentiles(values: number[]): TelemetryPercentileStats {
  const valid = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (valid.length === 0) {
    return { count: 0, p50: null, p90: null, p95: null, max: null };
  }
  const pick = (p: number) => {
    const idx = Math.min(valid.length - 1, Math.max(0, Math.ceil(valid.length * p) - 1));
    return Number(valid[idx].toFixed(2));
  };
  return {
    count: valid.length,
    p50: pick(0.5),
    p90: pick(0.9),
    p95: pick(0.95),
    max: Number(valid[valid.length - 1].toFixed(2)),
  };
}

/**
 * Builds an aggregated telemetry snapshot including cache hit rate, host hardware metrics,
 * latency percentiles, and the most recent `recentLimit` execution traces.
 */
export function getTelemetrySummary(recentLimit = 30): TelemetrySummary {
  const state = getTelemetryState();
  const all = state.traceOrder
    .map((id) => state.traces.get(id))
    .filter((t): t is ExecutionLatencyMetrics => Boolean(t));

  const cacheOps = state.cacheHits + state.cacheMisses;
  const fmaValues = all
    .map((t) => diffMs(t.timestamps.taskReceivedAt, t.timestamps.firstMeaningfulActionAt ?? t.timestamps.firstTokenAt))
    .filter((v): v is number => v !== null);

  return {
    totalTraces: all.length,
    completedTraces: all.filter((t) => t.status === 'COMPLETED').length,
    failedTraces: all.filter((t) => t.status === 'FAILED').length,
    cacheHits: state.cacheHits,
    cacheMisses: state.cacheMisses,
    cacheHitRate: cacheOps > 0 ? Number((state.cacheHits / cacheOps).toFixed(3)) : 0,
    cacheInvalidations: state.cacheInvalidations,
    modelReloadCount: state.modelReloadCount,
    activeQueueDepth: state.activeQueueDepth,
    hardware: sampleHostResources(),
    percentiles: {
      agentActivationMs: computePercentiles(
        all.map((t) => t.durations.agentActivationMs).filter((v): v is number => v !== null)
      ),
      contextCompilationMs: computePercentiles(
        all.map((t) => t.durations.contextCompilationMs).filter((v): v is number => v !== null)
      ),
      promptConstructionMs: computePercentiles(
        all.map((t) => t.durations.promptConstructionMs).filter((v): v is number => v !== null)
      ),
      modelQueueMs: computePercentiles(
        all.map((t) => t.durations.modelQueueMs).filter((v): v is number => v !== null)
      ),
      ttftMs: computePercentiles(
        all.map((t) => t.durations.ttftMs).filter((v): v is number => v !== null)
      ),
      firstMeaningfulActionMs: computePercentiles(fmaValues),
      totalTaskMs: computePercentiles(
        all.map((t) => t.durations.totalTaskMs).filter((v): v is number => v !== null)
      ),
      tokensPerSec: computePercentiles(
        all.map((t) => t.tokens.tokensPerSec).filter((v): v is number => v !== null)
      ),
    },
    recentTraces: all.slice(-recentLimit).reverse(),
  };
}

/**
 * Clears all stored telemetry traces and resets counters to zero.
 */
export function resetTelemetry(): void {
  globalTelemetry.__autocoderTelemetryState = {
    traces: new Map(),
    traceOrder: [],
    cacheHits: 0,
    cacheMisses: 0,
    cacheInvalidations: 0,
    modelReloadCount: 0,
    activeQueueDepth: 0,
  };
}
