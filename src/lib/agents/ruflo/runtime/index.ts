/**
 * @fileoverview Barrel module re-exporting Ruflo's low-latency runtime subsystems:
 * hardware performance configuration, telemetry tracing, central model routing,
 * model residency/inference runtime, legacy context engine, and persistent worker pool.
 */

export * from './perf-config';
export * from './telemetry';
export * from './model-router';
export * from './model-runtime';
export * from './worker-pool';
export { getPrecompiledSystemPrompt } from '../context/prompt-prefix-cache';
