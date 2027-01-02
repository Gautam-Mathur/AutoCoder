/**
 * @fileoverview Hardware-aware performance configuration, validation, and host
 * memory/VRAM envelope calculation for local Ollama inference and worker pooling.
 * Samples `/proc/meminfo` and Node `os` metrics to prevent swap thrashing.
 */

import fs from 'fs';
import os from 'os';

/**
 * Runtime performance, memory, cache, and concurrency settings for Ruflo execution.
 */
export interface PerformanceConfig {
  /** Maximum number of concurrently loaded local model instances (default: 1 for strict baseline; co-residency controlled via maxCoResidentModels). */
  maxLoadedModels: number;
  /** Maximum models permitted co-resident in RAM when combined weights + headroom fit within maxRamBudgetMb (default: 2 so 3B/7B + 14B coexist without swap). */
  maxCoResidentModels: number;
  /** Hard RAM ceiling allocated to AutoCoder + local LLM execution in MB (default: 20480 = 20 GB). */
  maxRamBudgetMb: number;
  /** Integrated GPU VRAM budget in MB (default: 1024 = 1 GB iGPU). */
  gpuVramBudgetMb: number;
  /** Fixed SSD persistent cache & storage budget in MB (default: 5120 = 5 GB). */
  ssdCacheMaxMb: number;
  /** Enable persistent L2 SSD cache (context packs, AST summaries). */
  ssdCacheEnabled: boolean;
  /** Enable deterministic content-addressed L2 inference response cache on SSD. */
  ssdInferenceCacheEnabled: boolean;
  /** Optimal CPU physical-core thread count for Ollama matrix eval. */
  ollamaNumThread: number;
  /** Ollama prompt prefill batch size. */
  ollamaNumBatch: number;
  /** Maximum parallel generations against the local model runtime (default: 1). */
  maxConcurrentGenerations: number;
  /** Number of lightweight in-process async agent workers. */
  workerPoolSize: number;
  /** Bounded pending task queue size across all 11 specialized agents. */
  maxQueueDepth: number;
  /** Ollama keep_alive setting (e.g. '-1', '5m', '30m'). */
  modelKeepAlive: string | number;
  /** Default context window target for inference turns. */
  defaultContextTokens: number;
  /** Maximum permitted context window (prevents huge RAM/KV spikes past 20GB ceiling). */
  maxContextTokens: number;
  /** Layer 2 task context soft char budget. */
  taskContextBudgetChars: number;
  /** Layer 3 extended context retrieval limit in chars. */
  extendedContextLimitChars: number;
  /** Maximum cached compiled contexts kept hot in L1 RAM (L2 SSD holds up to 5GB). */
  cacheMaxEntries: number;
  /** Context cache TTL in milliseconds. */
  cacheTtlMs: number;
  /** Config/model discovery cache TTL in milliseconds. */
  discoveryCacheTtlMs: number;
  /** Whether to run one-time background model prewarming on startup/pipeline start. */
  prewarmEnabled: boolean;
  /** Enable token streaming from local provider. */
  streamEnabled: boolean;
  /** Enable background execution workers. */
  backgroundExecutionEnabled: boolean;
  /** Task & model acquisition timeout in milliseconds. */
  taskTimeoutMs: number;
  /** Backpressure threshold ratio (used RAM / total RAM, e.g. 0.93). */
  memoryPressureThreshold: number;
}

/**
 * Heuristic physical-core count clamped to [4, 12] to avoid hyperthreading contention in Ollama.
 */
const physicalCoresEstimate = Math.max(
  4,
  Math.min(12, Math.floor(os.cpus().length / 2) || os.cpus().length || 8)
);

/**
 * Default hardware-aware configuration initialized from environment overrides and host CPU topology.
 */
export const DEFAULT_HARDWARE_AWARE_CONFIG: PerformanceConfig = {
  maxLoadedModels: 1,
  maxCoResidentModels: Math.max(
    1,
    Math.min(4, parseInt(process.env.AUTOCODER_MAX_CORESIDENT_MODELS || '2', 10) || 2)
  ),
  maxRamBudgetMb: Math.max(
    4096,
    parseInt(process.env.AUTOCODER_MAX_RAM_MB || '20480', 10) || 20480
  ),
  gpuVramBudgetMb: Math.max(
    0,
    parseInt(process.env.AUTOCODER_GPU_VRAM_MB || '1024', 10) || 1024
  ),
  ssdCacheMaxMb: Math.max(
    64,
    parseInt(process.env.AUTOCODER_SSD_MAX_MB || '5120', 10) || 5120
  ),
  ssdCacheEnabled: process.env.AUTOCODER_SSD_CACHE !== 'false',
  ssdInferenceCacheEnabled: process.env.AUTOCODER_SSD_INFERENCE_CACHE !== 'false',
  ollamaNumThread: Math.max(
    2,
    parseInt(process.env.OLLAMA_NUM_THREAD || String(physicalCoresEstimate), 10) || physicalCoresEstimate
  ),
  ollamaNumBatch: Math.max(
    128,
    Math.min(1024, parseInt(process.env.OLLAMA_NUM_BATCH || '512', 10) || 512)
  ),
  maxConcurrentGenerations: Math.max(
    1,
    Math.min(3, parseInt(process.env.AUTOCODER_MAX_CONCURRENT_GENERATIONS || '1', 10) || 1)
  ),
  workerPoolSize: Math.max(
    1,
    parseInt(process.env.AUTOCODER_WORKER_POOL_SIZE || '4', 10) || 4
  ),
  maxQueueDepth: Math.max(
    1,
    parseInt(process.env.AUTOCODER_MAX_QUEUE_DEPTH || '11', 10) || 11
  ),
  modelKeepAlive: (() => {
    const raw = process.env.OLLAMA_KEEP_ALIVE;
    if (!raw || !raw.trim()) return 600;
    if (raw.trim() === '-1') return -1;
    const asNum = Number(raw);
    return Number.isFinite(asNum) ? asNum : raw;
  })(),
  defaultContextTokens: Math.max(
    2048,
    parseInt(process.env.OLLAMA_DEFAULT_CTX || '4096', 10) || 4096
  ),
  maxContextTokens: Math.max(
    4096,
    parseInt(process.env.OLLAMA_MAX_CTX || '16384', 10) || 16384
  ),
  taskContextBudgetChars: Math.max(
    4000,
    parseInt(process.env.AUTOCODER_TASK_CONTEXT_CHARS || '14000', 10) || 14000
  ),
  extendedContextLimitChars: Math.max(
    2000,
    parseInt(process.env.AUTOCODER_EXTENDED_CONTEXT_CHARS || '12000', 10) || 12000
  ),
  cacheMaxEntries: Math.max(
    16,
    parseInt(process.env.AUTOCODER_CACHE_MAX_ENTRIES || '64', 10) || 64
  ),
  cacheTtlMs: Math.max(
    5000,
    parseInt(process.env.AUTOCODER_CACHE_TTL_MS || '300000', 10) || 300000
  ),
  discoveryCacheTtlMs: Math.max(
    1000,
    parseInt(process.env.AUTOCODER_DISCOVERY_CACHE_MS || '30000', 10) || 30000
  ),
  prewarmEnabled: process.env.AUTOCODER_PREWARM !== 'false',
  streamEnabled: process.env.AUTOCODER_STREAM !== 'false',
  backgroundExecutionEnabled: process.env.AUTOCODER_BG_WORKERS !== 'false',
  taskTimeoutMs: Math.max(
    5000,
    parseInt(process.env.AUTOCODER_TASK_TIMEOUT_MS || '600000', 10) || 600000
  ),
  memoryPressureThreshold: Math.min(
    0.98,
    Math.max(0.5, parseFloat(process.env.AUTOCODER_MEM_PRESSURE_RATIO || '0.93') || 0.93)
  ),
};

/**
 * Process-wide singleton holder ensuring config survives Next.js hot module reloads.
 */
const globalPerf = global as unknown as {
  __autocoderPerfConfig?: PerformanceConfig;
};

/**
 * Merges a partial performance configuration onto `base` and validates all numeric bounds,
 * throwing on out-of-range values.
 */
export function validatePerformanceConfig(
  partial: Partial<PerformanceConfig>,
  base: PerformanceConfig = DEFAULT_HARDWARE_AWARE_CONFIG
): PerformanceConfig {
  const merged: PerformanceConfig = { ...base, ...partial };
  if (typeof merged.modelKeepAlive === 'string' && /^-?\d+$/.test(merged.modelKeepAlive.trim())) {
    merged.modelKeepAlive = Number(merged.modelKeepAlive.trim());
  }
  if (!Number.isFinite(merged.maxLoadedModels) || merged.maxLoadedModels < 1) {
    throw new Error('Invalid PerformanceConfig: maxLoadedModels must be >= 1.');
  }
  if (!Number.isFinite(merged.maxCoResidentModels) || merged.maxCoResidentModels < 1 || merged.maxCoResidentModels > 4) {
    throw new Error('Invalid PerformanceConfig: maxCoResidentModels must be in [1, 4].');
  }
  if (!Number.isFinite(merged.maxConcurrentGenerations) || merged.maxConcurrentGenerations < 1) {
    throw new Error('Invalid PerformanceConfig: maxConcurrentGenerations must be >= 1.');
  }
  if (!Number.isFinite(merged.workerPoolSize) || merged.workerPoolSize < 1) {
    throw new Error('Invalid PerformanceConfig: workerPoolSize must be >= 1.');
  }
  if (!Number.isFinite(merged.maxQueueDepth) || merged.maxQueueDepth < 1) {
    throw new Error('Invalid PerformanceConfig: maxQueueDepth must be >= 1.');
  }
  if (merged.defaultContextTokens < 1024 || merged.defaultContextTokens > merged.maxContextTokens) {
    throw new Error('Invalid PerformanceConfig: defaultContextTokens must be in [1024, maxContextTokens].');
  }
  if (merged.cacheMaxEntries < 1 || merged.cacheTtlMs < 100) {
    throw new Error('Invalid PerformanceConfig: cacheMaxEntries and cacheTtlMs must be positive.');
  }
  if (!Number.isFinite(merged.maxRamBudgetMb) || merged.maxRamBudgetMb < 4096) {
    throw new Error('Invalid PerformanceConfig: maxRamBudgetMb must be >= 4096.');
  }
  if (!Number.isFinite(merged.gpuVramBudgetMb) || merged.gpuVramBudgetMb < 0) {
    throw new Error('Invalid PerformanceConfig: gpuVramBudgetMb must be >= 0.');
  }
  if (!Number.isFinite(merged.ssdCacheMaxMb) || merged.ssdCacheMaxMb < 1) {
    throw new Error('Invalid PerformanceConfig: ssdCacheMaxMb must be >= 1.');
  }
  if (!Number.isFinite(merged.memoryPressureThreshold) || merged.memoryPressureThreshold <= 0 || merged.memoryPressureThreshold > 1) {
    throw new Error('Invalid PerformanceConfig: memoryPressureThreshold must be in (0, 1].');
  }
  return merged;
}

/**
 * Returns the active process-wide `PerformanceConfig`, initializing or backfilling missing
 * fields from `DEFAULT_HARDWARE_AWARE_CONFIG` when needed.
 */
export function getPerformanceConfig(): PerformanceConfig {
  const existing = globalPerf.__autocoderPerfConfig;
  if (!existing) {
    globalPerf.__autocoderPerfConfig = { ...DEFAULT_HARDWARE_AWARE_CONFIG };
  } else if (
    existing.maxRamBudgetMb === undefined ||
    existing.gpuVramBudgetMb === undefined ||
    existing.ssdCacheMaxMb === undefined ||
    existing.ssdCacheEnabled === undefined ||
    existing.ssdInferenceCacheEnabled === undefined ||
    existing.maxCoResidentModels === undefined
  ) {
    globalPerf.__autocoderPerfConfig = {
      ...DEFAULT_HARDWARE_AWARE_CONFIG,
      ...existing,
    };
  }
  return globalPerf.__autocoderPerfConfig!;
}

/**
 * Validates and applies a partial update to the active `PerformanceConfig`.
 */
export function updatePerformanceConfig(partial: Partial<PerformanceConfig>): PerformanceConfig {
  const validated = validatePerformanceConfig(partial, getPerformanceConfig());
  globalPerf.__autocoderPerfConfig = validated;
  return validated;
}

/**
 * Resets the active `PerformanceConfig` back to `DEFAULT_HARDWARE_AWARE_CONFIG`.
 */
export function resetPerformanceConfig(): PerformanceConfig {
  globalPerf.__autocoderPerfConfig = { ...DEFAULT_HARDWARE_AWARE_CONFIG };
  return globalPerf.__autocoderPerfConfig;
}

/**
 * Computed inference options and memory budget breakdown for a single Ollama request.
 */
export interface HardwareInferenceEnvelope {
  numCtx: number;
  numThread: number;
  numBatch: number;
  numGpu: number;
  ramBudgetMb: number;
  gpuVramBudgetMb: number;
  estimatedWeightMb: number;
  estimatedKvMb: number;
}

/**
 * Estimates model weights memory footprint in MB based on parameter tag heuristics.
 */
export function estimateModelWeightsMb(modelName: string): number {
  const lower = String(modelName || '').toLowerCase();
  if (/3[02]b|34b|70b/.test(lower)) return 18600;
  if (/1[45]b/.test(lower)) return 9600;
  if (/12b|11b|9b/.test(lower)) return 8200;
  if (/[78]b/.test(lower)) return 4800;
  if (/[34]b/.test(lower)) return 2300;
  if (/1\.?5b|360m|500m/.test(lower)) return 1000;
  return 6200;
}

/**
 * Estimates KV cache overhead in MB for a given context window size and model parameter class.
 */
export function estimateKvCacheMb(modelName: string, numCtx: number): number {
  const lower = String(modelName || '').toLowerCase();
  const mbPer1kTokens = /3[02]b|34b/.test(lower)
    ? 220
    : /1[245]b/.test(lower)
    ? 140
    : /[78]b/.test(lower)
    ? 95
    : 50;
  return Math.round((numCtx / 1024) * mbPer1kTokens);
}

/**
 * Computes safe Ollama inference parameters staying strictly within the 20 GB RAM + 1 GB iGPU envelope.
 */
export function computeHardwareInferenceEnvelope(params: {
  modelName: string;
  neededContextTokens: number;
  config?: PerformanceConfig;
  hostAvailableRamMb?: number;
  hostSwapUsedMb?: number;
}): HardwareInferenceEnvelope {
  const cfg = params.config || getPerformanceConfig();
  const weightMb = estimateModelWeightsMb(params.modelName);
  const ramCeilingMb = cfg.maxRamBudgetMb;
  const runtimeReserveMb = 900; // OS/Node/SQLite reserve within AutoCoder's 20GB envelope
  const kvHeadroomMb = Math.max(256, ramCeilingMb - weightMb - runtimeReserveMb);

  const lower = String(params.modelName || '').toLowerCase();
  const mbPer1k = /3[02]b|34b/.test(lower)
    ? 220
    : /1[245]b/.test(lower)
    ? 140
    : /[78]b/.test(lower)
    ? 95
    : 50;

  // Align max safe context to 512-token boundaries based on remaining KV headroom
  const maxSafeCtxByRam = Math.max(2048, Math.floor((kvHeadroomMb / mbPer1k) * 1024 / 512) * 512);
  let cappedMaxCtx = Math.min(cfg.maxContextTokens, maxSafeCtxByRam);
  // Measured on this host: 14B @ 16384 ctx expands to ~12GB in Ollama; cap at 8192 (or 6144 under heavy swap)
  // to keep weights + KV cache in physical RAM and prevent 0.3 tok/s swap thrashing.
  const heavySwapPressure = typeof params.hostSwapUsedMb === 'number' && params.hostSwapUsedMb >= 8192;
  if (
    /1[245]b/.test(lower) &&
    (heavySwapPressure ||
      (params.neededContextTokens <= 8192 &&
        (cfg.maxCoResidentModels > 1 || (typeof params.hostAvailableRamMb === 'number' && params.hostAvailableRamMb < 10240))))
  ) {
    cappedMaxCtx = Math.min(cappedMaxCtx, heavySwapPressure ? 6144 : 8192);
  }
  const numCtx = Math.max(
    Math.min(cfg.defaultContextTokens, cappedMaxCtx),
    Math.min(cappedMaxCtx, params.neededContextTokens)
  );

  // Within a 1 GB iGPU budget (leaving ~256MB display headroom = ~768MB usable VRAM):
  // Small/medium models can offload early layers cleanly; 30B stays on host RAM to avoid UMA thrashing.
  let numGpu = 0;
  const usableVramMb = Math.max(0, cfg.gpuVramBudgetMb - 256);
  if (usableVramMb >= 512) {
    if (/3[02]b|34b|70b/.test(lower)) {
      numGpu = 0;
    } else if (/1[245]b/.test(lower)) {
      numGpu = 2;
    } else if (/[78]b/.test(lower)) {
      numGpu = 4;
    } else {
      numGpu = 6;
    }
  }

  return {
    numCtx,
    numThread: cfg.ollamaNumThread,
    numBatch: cfg.ollamaNumBatch,
    numGpu,
    ramBudgetMb: cfg.maxRamBudgetMb,
    gpuVramBudgetMb: cfg.gpuVramBudgetMb,
    estimatedWeightMb: weightMb,
    estimatedKvMb: estimateKvCacheMb(params.modelName, numCtx),
  };
}

/**
 * Point-in-time snapshot of host RAM, swap, CPU load, and memory-pressure status.
 */
export interface HostResourceSnapshot {
  ramTotalMb: number;
  ramAvailableMb: number;
  ramUsedMb: number;
  ramUsedRatio: number;
  swapTotalMb: number;
  swapUsedMb: number;
  cpuCount: number;
  loadAvg1m: number;
  memoryPressure: boolean;
}

/**
 * Reads actual OS memory & swap telemetry directly from Linux /proc/meminfo + os APIs (no estimation).
 */
export function sampleHostResources(
  threshold: number = getPerformanceConfig().memoryPressureThreshold
): HostResourceSnapshot {
  const totalBytes = os.totalmem();
  let availableBytes = os.freemem();
  let swapTotalBytes = 0;
  let swapFreeBytes = 0;

  try {
    if (fs.existsSync('/proc/meminfo')) {
      const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
      const availMatch = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/m);
      const swapTotalMatch = meminfo.match(/^SwapTotal:\s+(\d+)\s+kB/m);
      const swapFreeMatch = meminfo.match(/^SwapFree:\s+(\d+)\s+kB/m);
      if (availMatch) availableBytes = parseInt(availMatch[1], 10) * 1024;
      if (swapTotalMatch) swapTotalBytes = parseInt(swapTotalMatch[1], 10) * 1024;
      if (swapFreeMatch) swapFreeBytes = parseInt(swapFreeMatch[1], 10) * 1024;
    }
  } catch {
    // Fallback to os.freemem()
  }

  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const ramUsedRatio = totalBytes > 0 ? usedBytes / totalBytes : 0;
  const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);

  return {
    ramTotalMb: Math.round(totalBytes / (1024 * 1024)),
    ramAvailableMb: Math.round(availableBytes / (1024 * 1024)),
    ramUsedMb: Math.round(usedBytes / (1024 * 1024)),
    ramUsedRatio: Number(ramUsedRatio.toFixed(3)),
    swapTotalMb: Math.round(swapTotalBytes / (1024 * 1024)),
    swapUsedMb: Math.round(swapUsedBytes / (1024 * 1024)),
    cpuCount: os.cpus().length,
    loadAvg1m: Number((os.loadavg()[0] || 0).toFixed(2)),
    memoryPressure: ramUsedRatio >= threshold,
  };
}

/**
 * Hardware-derived context budget shared by context assembly, the integrity gate,
 * and the Ollama `num_ctx` request payload.
 */
export interface StageContextBudget {
  numCtx: number;
  maxInputTokens: number;
  reservedOutputTokens: number;
  safetyReserveTokens: number;
  ramBudgetMb: number;
  estimatedWeightMb: number;
  estimatedKvMb: number;
  host: HostResourceSnapshot;
}

/**
 * Computes a single hardware-safe stage context budget so AutoCoder's integrity gate
 * and Ollama's actual `num_ctx` always agree on the available memory window.
 *
 * @param params - Target routed model tag, expected output tokens, and optional overrides.
 * @returns Calculated {@link StageContextBudget}.
 * @throws Error if the hardware-safe window leaves fewer than `1024` input tokens.
 */
export function computeStageContextBudget(params: {
  modelName: string;
  expectedOutputTokens: number;
  config?: PerformanceConfig;
  host?: HostResourceSnapshot;
}): StageContextBudget {
  const base = params.config || getPerformanceConfig();
  const host = params.host || sampleHostResources(base.memoryPressureThreshold);

  // Starting reserve for OS, Node, SQLite and other processes on a 16 GB host.
  const hostSafeBudgetMb = Math.max(4096, host.ramTotalMb - 4096);
  const ramBudgetMb = Math.min(base.maxRamBudgetMb, hostSafeBudgetMb);
  const config = { ...base, maxRamBudgetMb: ramBudgetMb };

  const envelope = computeHardwareInferenceEnvelope({
    modelName: params.modelName,
    neededContextTokens: config.maxContextTokens,
    config,
    hostAvailableRamMb: host.ramAvailableMb,
    hostSwapUsedMb: host.swapUsedMb,
  });

  const safetyReserveTokens = 512;
  const reservedOutputTokens = Math.min(
    params.expectedOutputTokens,
    Math.floor(envelope.numCtx * 0.4)
  );
  const maxInputTokens =
    envelope.numCtx - reservedOutputTokens - safetyReserveTokens;

  if (maxInputTokens < 1024) {
    throw new Error(
      `Insufficient safe context for ${params.modelName}: num_ctx=${envelope.numCtx}, output=${reservedOutputTokens}.`
    );
  }

  return {
    numCtx: envelope.numCtx,
    maxInputTokens,
    reservedOutputTokens,
    safetyReserveTokens,
    ramBudgetMb,
    estimatedWeightMb: envelope.estimatedWeightMb,
    estimatedKvMb: envelope.estimatedKvMb,
    host,
  };
}
