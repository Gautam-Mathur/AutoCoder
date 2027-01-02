/**
 * @fileoverview Core LLM inference gateway supporting Ollama (local), OpenAI, and Anthropic.
 * Manages unproxied loopback HTTP dispatchers, cached config discovery, tier-based agent
 * model routing with auto-pull, L2 SSD response caching, adaptive hardware context sizing,
 * streaming idle watchdogs, tool-call normalization, and keep-alive heartbeats.
 */

import crypto from 'crypto';
import { prisma } from '../db';
import {
  computeHardwareInferenceEnvelope,
  emitModelResidencyEvent,
  ensureOllamaModelInstalled,
  evictOtherModelsIfLowRam,
  getPerformanceConfig,
  isOllamaModelInstalled,
  markTraceTimestamp,
  recordTraceMetrics,
  resolveAgentModelRoute,
  sampleHostResources,
  scheduleModelExecution,
  TaskPriority,
} from './ruflo/runtime';
import { getSsdCacheEntry, putSsdCacheEntry } from './ruflo/cache/ssd-cache-manager';

// Ensure localhost bypasses any system proxies so Ollama connections aren't intercepted by environment proxies
delete process.env.HTTP_PROXY;
delete process.env.http_proxy;
delete process.env.HTTPS_PROXY;
delete process.env.https_proxy;
process.env.no_proxy = '*';
process.env.NO_PROXY = '*';

const undici = typeof window === 'undefined' ? require('undici') : null;
const undiciAgent = undici ? undici.Agent : null;
const undiciFetch = undici ? undici.fetch : fetch;

// Direct unproxied dispatcher specifically for local loopback connections
/** Undici dispatcher with a 5s connect timeout for fast local health probes. */
export const directAgent = undiciAgent ? new undiciAgent({
  connect: { timeout: 5000 },
}) : null;

// Reusable Undici Agent with a 400-hour timeout (1,440,000,000 ms, cached globally)
/** Global cache slot preserving the long-timeout Undici dispatcher across Next.js HMR reloads. */
const globalForAgent = global as unknown as { ollamaAgent: any };
/** Long-lived Undici dispatcher preventing idle socket drops during slow local LLM runs. */
const longTimeoutDispatcher = globalForAgent.ollamaAgent ?? (undiciAgent ? new undiciAgent({
  connect: { timeout: 1440000000 },
  connectTimeout: 1440000000,   // 400 hours connect timeout
  headersTimeout: 1440000000,   // 400 hours in ms
  bodyTimeout: 1440000000,      // 400 hours in ms
  keepAliveTimeout: 1440000000, // 400 hours in ms
  keepAliveMaxTimeout: 1440000000,
}) : null);
if (process.env.NODE_ENV !== 'production' && typeof window === 'undefined') {
  globalForAgent.ollamaAgent = longTimeoutDispatcher;
}

/**
 * Normalized tool invocation returned by `runInferenceTurn`.
 */
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, any>;
  rawArguments?: string;
  parseError?: string;
}

/**
 * Provider-agnostic chat message format accepted by `runInference` and `runInferenceTurn`.
 */
export interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: Array<{
    id?: string;
    type?: 'function';
    function: {
      name: string;
      arguments: Record<string, any> | string;
    };
  }>;
  tool_call_id?: string;
  name?: string;
}

/**
 * Resolved LLM provider, endpoint, credential, and tier-routing configuration.
 */
export interface LLMConfig {
  provider: string;
  ollamaHost: string;
  ollamaModel: string;
  ollamaModel7b?: string;
  ollamaModel14b?: string;
  ollamaModel30b?: string;
  tierRoutingEnabled?: boolean;
  openaiApiKey: string;
  openaiModel: string;
  anthropicApiKey: string;
  anthropicModel: string;
  installedModels?: string[];
}

/**
 * Per-call options controlling model overrides, streaming callbacks, timeouts, tools,
 * scheduling priority, and cache behavior.
 */
export interface InferenceOptions {
  model?: string;
  /** Hardware-derived Ollama context window selected by the stage context planner. */
  numCtx?: number;
  temperature?: number;
  format?: 'json' | 'text';
  maxTokens?: number;
  timeoutMs?: number;
  firstTokenTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  signal?: AbortSignal;
  onChunk?: (text: string) => void;
  tools?: any[];
  fetchImpl?: (input: any, init?: any) => Promise<any>;
  configOverride?: Partial<LLMConfig>;
  correlationId?: string;
  conversationId?: string;
  agentName?: string;
  mode?: 'EXECUTION';
  priority?: TaskPriority;
  skipModelQueue?: boolean;
  autoPull?: boolean;
  bypassCache?: boolean;
}

/**
 * Full result of a single inference turn including text, parsed tool calls, and token telemetry.
 */
export interface InferenceTurnResult {
  content: string;
  toolCalls: ToolCall[];
  provider: string;
  model: string;
  durationMs: number;
  finishReason?: string;
  telemetry?: {
    ttftMs?: number;
    promptEvalCount?: number;
    promptEvalDurationMs?: number;
    evalCount?: number;
    evalDurationMs?: number;
    loadDurationMs?: number;
    tokensPerSec?: number;
    fromSsdCache?: boolean;
  };
}

import fs from 'fs';
import path from 'path';

/** Global cache slots for resolved `LLMConfig` and recent Ollama health probes. */
const globalInferenceCaches = global as unknown as {
  __cachedLLMConfig?: { config: LLMConfig; cachedAt: number; settingsMtimeMs: number; envSig: string };
  __cachedOllamaHealth?: { host: string; ok: boolean; cachedAt: number };
};

/**
 * Clears cached `LLMConfig` and Ollama health entries (e.g., after saving settings or pulling models).
 */
export function invalidateLLMConfigCache(): void {
  globalInferenceCaches.__cachedLLMConfig = undefined;
  globalInferenceCaches.__cachedOllamaHealth = undefined;
}

/**
 * Loads LLM configuration from environment defaults and `settings.json`, caching the result
 * by file mtime, env signature, and `discoveryCacheTtlMs` to avoid redundant `/api/tags` calls.
 */
export async function getLLMConfig(forceRefresh: boolean = false): Promise<LLMConfig> {
  const defaults = {
    provider: process.env.LLM_PROVIDER || 'ollama', // 'ollama' | 'openai' | 'anthropic'
    ollamaHost: process.env.OLLAMA_HOST || 'http://127.0.0.1:11434',
    ollamaModel: process.env.OLLAMA_MODEL || 'llama3:8b-instruct',
    ollamaModel7b: process.env.OLLAMA_MODEL_7B || 'qwen2.5:7b',
    ollamaModel14b: process.env.OLLAMA_MODEL_14B || 'qwen2.5-coder:14b',
    ollamaModel30b: process.env.OLLAMA_MODEL_30B || 'qwen3-coder:30b',
    openaiApiKey: process.env.OPENAI_API_KEY || '',
    openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
    anthropicModel: process.env.ANTHROPIC_MODEL || 'claude-3-5-sonnet-20241022',
  };

  const settingsPath = path.join(process.cwd(), 'settings.json');
  let settingsMtimeMs = 0;
  try {
    if (fs.existsSync(settingsPath)) {
      settingsMtimeMs = fs.statSync(settingsPath).mtimeMs;
    }
  } catch {}
  const defaultTierRouting = process.env.AUTOCODER_TIER_ROUTING !== 'false';
  const envSig = `${defaults.provider}|${defaults.ollamaHost}|${defaults.ollamaModel}|${defaults.ollamaModel7b}|${defaults.ollamaModel14b}|${defaults.ollamaModel30b}|${defaultTierRouting}`;
  const cacheTtl = getPerformanceConfig().discoveryCacheTtlMs;

  const cached = globalInferenceCaches.__cachedLLMConfig;
  if (
    !forceRefresh &&
    cached &&
    cached.settingsMtimeMs === settingsMtimeMs &&
    cached.envSig === envSig &&
    Date.now() - cached.cachedAt < cacheTtl
  ) {
    return { ...cached.config };
  }

  const config: LLMConfig = { ...defaults, tierRoutingEnabled: defaultTierRouting };
  if (fs.existsSync(settingsPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      if (data && typeof data === 'object') {
        for (const key of Object.keys(defaults) as Array<keyof typeof defaults>) {
          const val = data[key];
          if (typeof val === 'string' && val.trim().length > 0) {
            config[key] = val.trim();
          }
        }
        if (typeof data.tierRoutingEnabled === 'boolean') {
          config.tierRoutingEnabled = data.tierRoutingEnabled;
        }
      }
    } catch (e) {
      console.error('Error reading settings.json, using defaults:', e);
    }
  }
  if (process.env.OLLAMA_MODEL_7B?.trim()) config.ollamaModel7b = process.env.OLLAMA_MODEL_7B.trim();
  if (process.env.OLLAMA_MODEL_14B?.trim()) config.ollamaModel14b = process.env.OLLAMA_MODEL_14B.trim();
  if (process.env.OLLAMA_MODEL_30B?.trim()) config.ollamaModel30b = process.env.OLLAMA_MODEL_30B.trim();

  // Model fallback check: verify if the configured model is installed
  if (config.provider === 'ollama') {
    const hostsToTry = Array.from(new Set([
      config.ollamaHost,
      'http://127.0.0.1:11434',
      'http://localhost:11434',
      'http://0.0.0.0:11434',
    ]));

    for (const h of hostsToTry) {
      try {
        const res = await undiciFetch(`${h}/api/tags`, {
          method: 'GET',
          cache: 'no-store',
          signal: AbortSignal.timeout(3000),
          ...(longTimeoutDispatcher ? { dispatcher: longTimeoutDispatcher } : {} as any),
        });
        if (res.ok) {
          config.ollamaHost = h;
          globalInferenceCaches.__cachedOllamaHealth = { host: h, ok: true, cachedAt: Date.now() };
          const data = await res.json();
          if (data && Array.isArray(data.models)) {
            config.installedModels = data.models.map((m: any) => String(m.name || ''));
          }
          break;
        }
      } catch (e) {
        // Endpoint is offline on this host, try fallback
      }
    }
  }

  globalInferenceCaches.__cachedLLMConfig = {
    config: { ...config },
    cachedAt: Date.now(),
    settingsMtimeMs,
    envSig,
  };

  return config;
}

/**
 * Probes the configured Ollama host and loopback fallbacks (`/api/tags`), caching positive
 * results for 15 seconds.
 */
export async function checkOllamaConnection(host: string): Promise<boolean> {
  const cachedHealth = globalInferenceCaches.__cachedOllamaHealth;
  if (
    cachedHealth &&
    cachedHealth.ok &&
    cachedHealth.host === host &&
    Date.now() - cachedHealth.cachedAt < 15_000
  ) {
    return true;
  }

  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  process.env.no_proxy = '*';
  process.env.NO_PROXY = '*';

  const hostsToTry = Array.from(new Set([
    host,
    'http://127.0.0.1:11434',
    'http://localhost:11434',
    'http://0.0.0.0:11434',
  ]));

  for (const h of hostsToTry) {
    try {
      const res = await undiciFetch(`${h}/api/tags`, {
        method: 'GET',
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
        ...(directAgent ? { dispatcher: directAgent } : {} as any),
      });
      if (res.ok) {
        globalInferenceCaches.__cachedOllamaHealth = { host: h, ok: true, cachedAt: Date.now() };
        return true;
      }
    } catch (e) {
      // Continue to next host attempt
    }
  }
  return false;
}

/**
 * Strips leading/trailing Markdown ```json code fences from raw LLM responses.
 */
export function cleanJsonResponse(text: string): string {
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^```(?:json)?\n?/i, '').replace(/\n?```$/i, '');
  return cleaned.trim();
}

/**
 * Safely parses provider tool-call arguments (object or JSON string), capturing parse errors
 * rather than throwing so agents can surface structured feedback.
 */
function parseToolArguments(raw: unknown): {
  parsed: Record<string, any>;
  rawArguments?: string;
  parseError?: string;
} {
  if (raw === undefined || raw === null || raw === '') {
    return { parsed: {} };
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { parsed: raw as Record<string, any> };
  }
  if (typeof raw === 'string') {
    try {
      const val = JSON.parse(raw);
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        return { parsed: val, rawArguments: raw };
      }
      return {
        parsed: {},
        rawArguments: raw,
        parseError: 'Tool arguments JSON did not decode to an object.',
      };
    } catch (err: any) {
      return {
        parsed: {},
        rawArguments: raw,
        parseError: `Invalid JSON arguments: ${err?.message || err}`,
      };
    }
  }
  return {
    parsed: {},
    parseError: `Unsupported tool arguments type: ${typeof raw}`,
  };
}

/**
 * Normalizes raw tool-call objects from Ollama, OpenAI, or Anthropic into uniform `ToolCall` records.
 */
function normalizeProviderToolCalls(
  rawToolCalls: any[],
  startIdx: number = 0
): ToolCall[] {
  const out: ToolCall[] = [];
  let idx = startIdx;
  for (const tc of rawToolCalls) {
    if (!tc) continue;
    const fn = tc.function || tc;
    const name = typeof fn?.name === 'string' ? fn.name.trim() : '';
    if (!name) continue;
    const { parsed, rawArguments, parseError } = parseToolArguments(
      fn?.arguments ?? tc.input ?? tc.arguments
    );
    out.push({
      id: typeof tc.id === 'string' && tc.id.trim() ? tc.id : `call_${idx}`,
      name,
      arguments: parsed,
      ...(rawArguments !== undefined ? { rawArguments } : {}),
      ...(parseError ? { parseError } : {}),
    });
    idx++;
  }
  return out;
}

/**
 * Converts internal `Message` items into Ollama `/api/chat` message payloads.
 */
function formatMessagesForOllama(messages: Message[]): any[] {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      return {
        role: 'assistant',
        content: m.content || '',
        tool_calls: m.tool_calls.map((tc) => ({
          ...(tc.id ? { id: tc.id } : {}),
          type: 'function',
          function: {
            name: tc.function.name,
            arguments:
              typeof tc.function.arguments === 'string'
                ? parseToolArguments(tc.function.arguments).parsed
                : tc.function.arguments || {},
          },
        })),
      };
    }
    if (m.role === 'tool') {
      return {
        role: 'tool',
        content: m.content || '',
        ...(m.name ? { tool_name: m.name } : {}),
      };
    }
    return { role: m.role, content: m.content || '' };
  });
}

/**
 * Converts internal `Message` items into OpenAI Chat Completions message payloads.
 */
function formatMessagesForOpenAI(messages: Message[]): any[] {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.tool_calls.map((tc, idx) => ({
          id: tc.id || `call_${idx}`,
          type: 'function',
          function: {
            name: tc.function.name,
            arguments:
              typeof tc.function.arguments === 'string'
                ? tc.function.arguments
                : JSON.stringify(tc.function.arguments || {}),
          },
        })),
      };
    }
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.tool_call_id || 'call_0',
        ...(m.name ? { name: m.name } : {}),
        content: m.content || '',
      };
    }
    return { role: m.role, content: m.content || '' };
  });
}

/**
 * Converts internal `Message` items into Anthropic Messages API blocks (excluding `system`,
 * which is passed separately via the top-level `system` field).
 */
function formatMessagesForAnthropic(messages: Message[]): any[] {
  const formatted: any[] = [];
  const nonSystem = messages.filter((m) => m.role !== 'system');

  for (const m of nonSystem) {
    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      const blocks: any[] = [];
      if (m.content && m.content.trim()) {
        blocks.push({ type: 'text', text: m.content });
      }
      m.tool_calls.forEach((tc, idx) => {
        const inputObj =
          typeof tc.function.arguments === 'string'
            ? parseToolArguments(tc.function.arguments).parsed
            : tc.function.arguments || {};
        blocks.push({
          type: 'tool_use',
          id: tc.id || `toolu_${idx}`,
          name: tc.function.name,
          input: inputObj,
        });
      });
      formatted.push({ role: 'assistant', content: blocks });
    } else if (m.role === 'tool') {
      const resultBlock = {
        type: 'tool_result',
        tool_use_id: m.tool_call_id || 'toolu_0',
        content: m.content || '',
      };
      const prev = formatted[formatted.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
        prev.content.push(resultBlock);
      } else {
        formatted.push({ role: 'user', content: [resultBlock] });
      }
    } else {
      formatted.push({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content || '',
      });
    }
  }

  return formatted;
}

/**
 * Converts OpenAI-style function tool schemas into Anthropic's `input_schema` tool format.
 */
function convertToolsForAnthropic(tools: any[]): any[] {
  return tools.map((t) => {
    if (t?.type === 'function' && t?.function) {
      return {
        name: t.function.name,
        description: t.function.description || '',
        input_schema: t.function.parameters || { type: 'object', properties: {}, required: [] },
      };
    }
    return t;
  });
}

/**
 * Convenience wrapper around `runInferenceTurn` returning only the generated text content.
 */
export async function runInference(
  messages: Message[],
  options: InferenceOptions = {}
): Promise<string> {
  const turn = await runInferenceTurn(messages, options);
  return turn.content;
}

/**
 * Executes a single LLM inference turn across Ollama, OpenAI, or Anthropic, handling:
 * - deterministic mock responses when `MOCK_INFERENCE === 'true'`
 * - tier-based agent model routing and automatic Ollama model pulling
 * - L2 SSD response cache lookup/storage for low-temperature deterministic turns
 * - adaptive hardware `num_ctx`/RAM eviction, streaming watchdogs, and retry on transient stalls
 */
export async function runInferenceTurn(
  messages: Message[],
  options: InferenceOptions = {}
): Promise<InferenceTurnResult> {
  // Ensure loopback bypasses any system environment proxies
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  process.env.no_proxy = '*';
  process.env.NO_PROXY = '*';

  const mockWrap = (content: string): InferenceTurnResult => ({
    content,
    toolCalls: [],
    provider: 'mock',
    model: 'mock',
    durationMs: 0,
    finishReason: 'stop',
  });

  if (process.env.MOCK_INFERENCE === 'true') {
    const sysPrompt = messages.find(m => m.role === 'system')?.content || '';
    if (sysPrompt.includes('You are the Queen Agent')) {
      return mockWrap(JSON.stringify({
        contextType: "canonical",
        mvpId: "MVP-001",
        projectName: "Todo App",
        problemStatement: "Manage tasks efficiently",
        projectDescription: "A robust task list app",
        projectGoal: "Provide CRUD operations for tasks",
        mvpScope: {
          included: ["Add Task", "Delete Task", "View Tasks"],
          excluded: ["Collaborative editing", "Push notifications"]
        },
        constraints: ["SQLite only", "Local execution"],
        risks: ["Data corruption if disk full"],
        agentInstructions: {
          planner: "Map tasks",
          architect: "Design structure",
          system: "Design DB tables",
          designer: "Create layout",
          reviewer: "Review specs",
          coder: "Write code",
          tester: "Write tests",
          debugger: "Debug errors",
          security: "Audit vulnerabilities",
          refiner: "Refine output"
        }
      }));
    }
    if (sysPrompt.includes('You are the Planner Agent')) {
      return mockWrap(JSON.stringify({
        contextType: "canonical",
        projectName: "Todo App",
        mvpReference: "MVP-001",
        recommendedTechStack: {
          frontend: "react",
          backend: "express",
          database: "sqlite",
          authentication: "none",
          deployment: "local",
          additionalTechnologies: []
        },
        features: [
          {
            id: "Feature-001",
            mvpReference: "MVP-001",
            name: "Add Task",
            description: "User can type task and add it",
            priority: "Critical"
          }
        ],
        functionalRequirements: ["Support adding tasks"],
        nonFunctionalRequirements: {
          security: ["None"],
          performance: ["Fast response"],
          scalability: ["Single user scale"],
          usability: ["Simple input"],
          maintainability: ["Clean components"],
          accessibility: ["Accessible elements"],
          reliability: ["Local storage persist"]
        },
        deliverables: ["TodoPage component"],
        agentInstructions: {
          architect: "Map TodoPage",
          system: "Design task schema",
          designer: "Map UI props",
          coder: "Synthesize page",
          tester: "Verify tasks add",
          debugger: "Fix index errors",
          security: "Sanitize inputs"
        }
      }));
    }
    if (sysPrompt.includes('You are the Architect Agent')) {
      return mockWrap(JSON.stringify({
        contextType: "canonical",
        projectName: "Todo App",
        mvpReference: "MVP-001",
        architectureStyle: "layered",
        projectStructure: {
          root: "src",
          directories: ["pages", "components"],
          files: [
            { path: "src/pages/TodoPage.tsx", module: "Module-001" },
            { path: "src/components/TodoItem.tsx", module: "Module-001" }
          ]
        },
        modules: [
          {
            id: "Module-001",
            name: "TodoModule",
            purpose: "CRUD for tasks",
            supportsFeatures: ["Feature-001"],
            directories: ["src/pages", "src/components"],
            files: ["src/pages/TodoPage.tsx", "src/components/TodoItem.tsx"],
            dependsOn: [],
            usedBy: []
          }
        ],
        sharedResources: {
          configuration: [],
          constants: [],
          types: [],
          utilities: [],
          middleware: [],
          assets: [],
          environment: [],
          others: []
        },
        projectConventions: {
          namingConvention: "camelCase",
          folderConvention: "lowercase",
          codingConvention: "standard",
          importConvention: "absolute"
        }
      }));
    }
    if (sysPrompt.includes('You are the System Agent')) {
      return mockWrap(JSON.stringify({
        contextType: "canonical",
        projectName: "Todo App",
        mvpReference: "MVP-001",
        database: {
          type: "sqlite",
          entities: [
            {
              id: "Entity-001",
              name: "Task",
              purpose: "Stores todo items",
              fields: ["id: string", "title: string"],
              relationships: [],
              indexes: [],
              constraints: []
            }
          ]
        },
        apis: [
          {
            id: "API-001",
            name: "addTodo",
            method: "POST",
            route: "/api/todos",
            purpose: "Creates tasks",
            featureId: "Feature-001",
            request: {},
            response: {},
            middleware: []
          }
        ],
        routing: {
          routerStructure: [
            { apiId: "API-001", path: "/api/todos" }
          ],
          routeGroups: []
        },
        middleware: [],
        services: [
          { id: "Service-001", name: "TodoService", purpose: "Handles tasks persistence", usedByApis: ["API-001"] }
        ],
        configuration: {
          environmentVariables: [],
          storage: [],
          cache: [],
          externalServices: [],
          authentication: [],
          authorization: [],
          others: []
        },
        backendRules: {
          validationRules: [],
          businessRules: [],
          errorHandling: [],
          securityPolicies: []
        }
      }));
    }
    if (sysPrompt.includes('You are the Designer Agent')) {
      return mockWrap(JSON.stringify({
        contextType: "canonical",
        projectName: "Todo App",
        mvpReference: "MVP-001",
        designPhilosophy: {
          theme: "dark",
          designPrinciples: ["Simple", "Clean"],
          targetExperience: "Smooth task additions",
          brandingGuidelines: []
        },
        navigation: {
          primaryNavigation: [],
          secondaryNavigation: [],
          userFlows: []
        },
        pages: [
          {
            id: "Page-Login",
            name: "TodoPage",
            purpose: "Manage tasks layout",
            layout: "standard",
            supportsFeature: "Feature-001",
            components: ["Component-001"]
          }
        ],
        components: [
          {
            id: "Component-001",
            name: "TodoItem",
            purpose: "List task line view",
            pageId: "Page-Login",
            variants: [],
            states: []
          }
        ],
        designSystem: {
          colors: ["bg-slate-900"],
          typography: [],
          spacing: [],
          icons: [],
          animations: [],
          responsiveBreakpoints: [],
          elevation: [],
          borders: []
        },
        accessibility: {
          standards: [],
          requirements: []
        },
        interactionGuidelines: {
          feedback: [],
          transitions: [],
          errorStates: [],
          loadingStates: []
        }
      }));
    }
    if (sysPrompt.includes('Blueprinter in a strict')) {
      return mockWrap(JSON.stringify({
        blueprints: [
          {
            file: "src/pages/TodoPage.tsx",
            purpose: "Render tasks list",
            imports: [],
            exports: ["TodoPage"],
            dependencies: [],
            interfaces: [],
            functions: ["render"],
            apiUsage: [],
            componentRelationships: [],
            acceptanceCriteria: []
          }
        ]
      }));
    }
    if (sysPrompt.includes('You are the Coder Agent')) {
      return mockWrap(JSON.stringify({
        contextType: "canonical",
        projectName: "Todo App",
        mvpReference: "MVP-001",
        generatedFiles: [
          {
            path: "src/pages/TodoPage.tsx",
            architectFileId: "src/pages/TodoPage.tsx",
            module: "Module-001",
            implementsFeatures: ["Feature-001"],
            type: "page",
            language: "tsx",
            content: "export function TodoPage() { return <div>Todo Page</div>; }"
          }
        ],
        generationSummary: {
          filesGenerated: 1,
          filesSkipped: [],
          conflicts: [],
          warnings: [],
          status: "Success"
        }
      }));
    }
    if (sysPrompt.includes('You are the Tester Agent')) {
      return mockWrap(JSON.stringify({
        contextType: "canonical",
        projectName: "Todo App",
        mvpReference: "MVP-001",
        generatedTestFiles: [
          {
            id: "Test-001",
            path: "src/__tests__/TodoPage.test.tsx",
            targetFile: "src/pages/TodoPage.tsx",
            coversFeature: "Feature-001",
            type: "unit",
            language: "tsx",
            content: "describe('TodoPage', () => {})"
          }
        ],
        testReport: {
          summary: {
            totalTests: 1,
            passed: 1,
            failed: 0,
            skipped: 0,
            coverage: "100%",
            coveredFeatures: ["Feature-001"],
            missingFeatures: []
          },
          defects: [],
          warnings: [],
          status: "Success"
        }
      }));
    }
    if (sysPrompt.includes('You are the Debugger Agent')) {
      return mockWrap(JSON.stringify({
        contextType: "canonical",
        projectName: "Todo App",
        mvpReference: "MVP-001",
        debugReport: {
          issues: [],
          summary: {
            issuesDetected: 0,
            issuesResolved: 0,
            remainingIssues: 0
          },
          warnings: [],
          status: "Success"
        }
      }));
    }
    if (sysPrompt.includes('You are the Security Agent')) {
      return mockWrap(JSON.stringify({
        contextType: "canonical",
        projectName: "Todo App",
        mvpReference: "MVP-001",
        securityReport: {
          issues: [],
          summary: {
            critical: 0,
            high: 0,
            medium: 0,
            low: 0,
            informational: 0
          },
          warnings: [],
          status: "Success"
        }
      }));
    }
    if (sysPrompt.includes('Reviewer agent in a')) {
      return mockWrap(JSON.stringify({
        qualityScore: 95,
        annotations: []
      }));
    }
    throw new Error(`UAT Mock Inference: unknown agent prompt matching: ${sysPrompt.slice(0, 100)}`);
  }

/** Combines multiple `AbortSignal` instances so aborting any signal aborts the derived signal. */
function combineAbortSignals(...signals: AbortSignal[]): AbortSignal {
  const controller = new AbortController();
  for (const sig of signals) {
    if (!sig) continue;
    if (sig.aborted) { controller.abort(sig.reason); return controller.signal; }
    sig.addEventListener('abort', () => controller.abort(sig.reason), { once: true });
  }
  return controller.signal;
}

  const baseConfig: LLMConfig = options.configOverride?.provider && options.fetchImpl
    ? {
        provider: options.configOverride.provider,
        ollamaHost: options.configOverride.ollamaHost || 'http://127.0.0.1:11434',
        ollamaModel: options.configOverride.ollamaModel || 'llama3:8b-instruct',
        ...(options.configOverride.ollamaModel7b ? { ollamaModel7b: options.configOverride.ollamaModel7b } : {}),
        ...(options.configOverride.ollamaModel14b ? { ollamaModel14b: options.configOverride.ollamaModel14b } : {}),
        ...(options.configOverride.ollamaModel30b ? { ollamaModel30b: options.configOverride.ollamaModel30b } : {}),
        ...(typeof options.configOverride.tierRoutingEnabled === 'boolean'
          ? { tierRoutingEnabled: options.configOverride.tierRoutingEnabled }
          : {}),
        openaiApiKey: options.configOverride.openaiApiKey || '',
        openaiModel: options.configOverride.openaiModel || 'gpt-4o-mini',
        anthropicApiKey: options.configOverride.anthropicApiKey || '',
        anthropicModel: options.configOverride.anthropicModel || 'claude-3-5-sonnet-20241022',
        installedModels: options.configOverride.installedModels,
      }
    : { ...(await getLLMConfig()), ...(options.configOverride || {}) };

  const config = baseConfig;
  const temp = options.temperature ?? 0.2;
  const hasTools = Array.isArray(options.tools) && options.tools.length > 0;
  // Never force strict JSON output mode alongside tool definitions (Ollama conflicts format:'json' + tools)
  const isJson = options.format === 'json' && !hasTools;

  // Combine client abort signal with timeout signal (400 hours / 1,440,000s)
  const startTime = Date.now();
  if (options.model) {
    if (config.provider === 'ollama') config.ollamaModel = options.model;
    else if (config.provider === 'openai') config.openaiModel = options.model;
    else if (config.provider === 'anthropic') config.anthropicModel = options.model;
  }

  const ollamaFetchFn = options.fetchImpl || undiciFetch;
  const shouldAutoPull =
    options.autoPull !== undefined
      ? options.autoPull
      : process.env.AUTOCODER_AUTO_PULL_MODELS !== 'false';

  let routedTier: string | null = null;
  let effectiveInstalledModels = config.installedModels;
  const hasOverrideTierModels = Boolean(
    options.configOverride?.ollamaModel7b ||
    options.configOverride?.ollamaModel14b ||
    options.configOverride?.ollamaModel30b
  );
  const useTierRouting =
    config.provider === 'ollama' &&
    !options.model &&
    config.tierRoutingEnabled !== false &&
    (options.configOverride?.tierRoutingEnabled === true ||
      !options.configOverride?.ollamaModel ||
      hasOverrideTierModels ||
      !options.fetchImpl);
  const tierModels = useTierRouting
    ? {
        '7B': config.ollamaModel7b,
        '14B': config.ollamaModel14b,
        '30B': config.ollamaModel30b,
      }
    : undefined;

  // Route agent to configured 7B/14B/30B model tier and auto-pull missing Ollama weights if enabled
  if (options.agentName || useTierRouting) {
    const rawConfiguredModel =
      config.provider === 'ollama'
        ? config.ollamaModel
        : config.provider === 'openai'
        ? config.openaiModel
        : config.anthropicModel;

    const routedAgentName = options.agentName || 'Queen';

    try {
      const preRoute = resolveAgentModelRoute({
        agentName: routedAgentName,
        provider: config.provider,
        configuredModel: rawConfiguredModel,
        tierModels,
        enableTierRouting: useTierRouting,
      });

      if (
        !preRoute.deterministicOnly &&
        config.provider === 'ollama' &&
        shouldAutoPull &&
        ((effectiveInstalledModels && !isOllamaModelInstalled(preRoute.modelTag, effectiveInstalledModels)) ||
          !options.fetchImpl)
      ) {
        const pullOutcome = await ensureOllamaModelInstalled({
          host: config.ollamaHost,
          modelName: preRoute.modelTag,
          installedModels: effectiveInstalledModels,
          autoPull: shouldAutoPull,
          fetchImpl: ollamaFetchFn,
          signal: options.signal,
        });
        effectiveInstalledModels = pullOutcome.installedModels;
        if (pullOutcome.downloaded) {
          invalidateLLMConfigCache();
        }
      }

      const route = resolveAgentModelRoute({
        agentName: routedAgentName,
        provider: config.provider,
        configuredModel: rawConfiguredModel,
        installedModels: !options.fetchImpl ? effectiveInstalledModels : options.configOverride?.installedModels ? effectiveInstalledModels : undefined,
        tierModels,
        enableTierRouting: useTierRouting,
      });
      routedTier = route.modelTier;
      if (route.deterministicOnly) {
        throw new Error(`Deterministic-only agent "${routedAgentName}" cannot invoke LLM inference.`);
      }
      if (config.provider === 'ollama') {
        config.ollamaModel = route.modelTag;
        if (options.correlationId || process.env.MOCK_INFERENCE !== 'true') {
          console.log(
            `[ModelRouter] agent=${options.agentName ? routedAgentName : `${routedAgentName}(unattributed)`} model=${route.modelTag} reason="${route.reason || 'routed'}"`
          );
        }
      }
    } catch (routeErr: any) {
      if (routeErr?.name === 'ModelRoutingError') {
        recordTraceMetrics(options.correlationId, {
          status: 'FAILED',
          failureReason: routeErr.message,
        });
      }
      throw routeErr;
    }
  } else if (
    config.provider === 'ollama' &&
    shouldAutoPull &&
    ((effectiveInstalledModels && !isOllamaModelInstalled(config.ollamaModel, effectiveInstalledModels)) ||
      !options.fetchImpl)
  ) {
    const pullOutcome = await ensureOllamaModelInstalled({
      host: config.ollamaHost,
      modelName: config.ollamaModel,
      installedModels: effectiveInstalledModels,
      autoPull: shouldAutoPull,
      fetchImpl: ollamaFetchFn,
      signal: options.signal,
    });
    if (pullOutcome.downloaded) {
      invalidateLLMConfigCache();
    }
  }

  const defaultWallTimeoutMs = Math.max(
    60_000,
    parseInt(process.env.OLLAMA_TOTAL_TIMEOUT_MS || '1800000', 10) || 1_800_000
  );
  const effectiveTimeout = options.timeoutMs ?? defaultWallTimeoutMs;
  const firstTokenTimeoutMs = Math.min(
    effectiveTimeout,
    options.firstTokenTimeoutMs ??
      (Math.max(15_000, parseInt(process.env.OLLAMA_FIRST_TOKEN_TIMEOUT_MS || '600000', 10) || 600_000))
  );
  const streamIdleTimeoutMs = Math.min(
    effectiveTimeout,
    options.streamIdleTimeoutMs ??
      (Math.max(5_000, parseInt(process.env.OLLAMA_STREAM_IDLE_MS || '90000', 10) || 90_000))
  );
  const timeoutSignal = typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(effectiveTimeout)
    : (() => { const c = new AbortController(); setTimeout(() => c.abort(), effectiveTimeout); return c.signal; })();
  const combinedSignal: AbortSignal = options.signal ? combineAbortSignals(options.signal, timeoutSignal) : timeoutSignal;

  let result = '';
  let toolCalls: ToolCall[] = [];
  let finishReason: string | undefined;
  let ttftMs: number | undefined;
  let promptEvalCount: number | undefined;
  let promptEvalDurationMs: number | undefined;
  let evalCount: number | undefined;
  let evalDurationMs: number | undefined;
  let loadDurationMs: number | undefined;

  const remoteFetchFn = options.fetchImpl || fetch;
  const perfCfg = getPerformanceConfig();
  const targetModelName =
    config.provider === 'ollama'
      ? config.ollamaModel
      : config.provider === 'openai'
      ? config.openaiModel
      : config.anthropicModel;

  // L2 Persistent 5 GB SSD Inference Cache (accelerates identical deterministic turns across runs/retries)
  const useSsdInferenceCache =
    !options.fetchImpl &&
    !options.bypassCache &&
    perfCfg.ssdCacheEnabled &&
    perfCfg.ssdInferenceCacheEnabled &&
    temp <= 0.25;

  const inferenceCacheKey = useSsdInferenceCache
    ? crypto
        .createHash('sha256')
        .update(
          JSON.stringify({
            provider: config.provider,
            model: targetModelName,
            temp,
            isJson,
            maxTokens: options.maxTokens || null,
            tools: options.tools || null,
            messages,
          })
        )
        .digest('hex')
    : '';

  if (useSsdInferenceCache && inferenceCacheKey) {
    const cachedTurn = getSsdCacheEntry<{
      content: string;
      toolCalls: ToolCall[];
      finishReason?: string;
      promptEvalCount?: number;
      evalCount?: number;
    }>({
      bucket: 'llm-responses',
      key: inferenceCacheKey,
    });
    if (cachedTurn) {
      markTraceTimestamp(options.correlationId, 'headersReceivedAt');
      if (cachedTurn.content && options.onChunk) {
        options.onChunk(cachedTurn.content);
      }
      markTraceTimestamp(options.correlationId, 'firstTokenAt');
      markTraceTimestamp(options.correlationId, 'firstMeaningfulActionAt');
      const durationMs = Math.max(1, Date.now() - startTime);
      recordTraceMetrics(options.correlationId, {
        model: targetModelName,
        modelTier: routedTier,
        modelLoadMs: 0,
        modelWasResident: true,
        promptPrefillMs: 0,
        generationMs: durationMs,
        promptTokens: cachedTurn.promptEvalCount,
        generatedTokens: cachedTurn.evalCount,
      });
      return {
        content: cachedTurn.content,
        toolCalls: cachedTurn.toolCalls || [],
        provider: config.provider,
        model: targetModelName,
        durationMs,
        finishReason: cachedTurn.finishReason,
        telemetry: {
          ttftMs: 1,
          promptEvalCount: cachedTurn.promptEvalCount,
          promptEvalDurationMs: 0,
          evalCount: cachedTurn.evalCount,
          evalDurationMs: durationMs,
          loadDurationMs: 0,
          fromSsdCache: true,
        },
      };
    }
  }

  // Execute provider HTTP call either directly or through the residency-aware model queue
  const executeProviderTurn = async () => {
    const requestStartTime = Date.now();
    if (config.provider === 'ollama') {
      const host = config.ollamaHost;
      const formattedMessages = formatMessagesForOllama(messages);
      const promptChars =
        messages.reduce(
          (sum, m) =>
            sum +
            (m.content || '').length +
            (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0),
          0
        ) + (hasTools ? JSON.stringify(options.tools).length : 0);
      const promptTokens = Math.ceil(promptChars / 4);
      const stageOutCap =
        options.agentName === 'Coder' ||
        options.agentName === 'Debugger' ||
        options.agentName === 'Blueprinter'
          ? 4096
          : 3072;
      const expectedOutputTokens = Math.min(options.maxTokens || stageOutCap, stageOutCap);
      const neededCtx = promptTokens + expectedOutputTokens + 512;
      const hostSnap = sampleHostResources();
      const hwEnvelope = computeHardwareInferenceEnvelope({
        modelName: config.ollamaModel,
        neededContextTokens: neededCtx,
        config: perfCfg,
        hostAvailableRamMb: hostSnap.ramAvailableMb,
        hostSwapUsedMb: hostSnap.swapUsedMb,
      });

      if (!options.fetchImpl) {
        const isAlive = await checkOllamaConnection(host);
        if (!isAlive) {
          throw new Error(`Ollama is not running at ${host}. Please start Ollama before executing.`);
        }
        const evictOutcome = await evictOtherModelsIfLowRam({
          host,
          targetModel: config.ollamaModel,
          targetCtxTokens: hwEnvelope.numCtx,
          maxRamBudgetMb: perfCfg.maxRamBudgetMb,
          hostSwapUsedMb: hostSnap.swapUsedMb,
          allowDuringSlotPreparation: true,
          fetchImpl: ollamaFetchFn,
        }).catch(() => null);
        const alreadyResident = Boolean(evictOutcome?.keptModels?.includes(config.ollamaModel));
        if (!alreadyResident) {
          emitModelResidencyEvent({
            phase: 'loading',
            model: config.ollamaModel,
            agentName: options.agentName,
            conversationId: options.conversationId,
            targetModel: config.ollamaModel,
            residentModels: evictOutcome?.keptModels || [],
            reason: `Loading "${config.ollamaModel}" for ${options.agentName || 'Agent'} (ctx=${hwEnvelope.numCtx})`,
          });
        }
      }

      const payload: any = {
        model: config.ollamaModel,
        messages: formattedMessages,
        keep_alive: perfCfg.modelKeepAlive === '-1' ? -1 : perfCfg.modelKeepAlive,
        options: {
          temperature: temp,
          num_ctx: Math.min(options.numCtx ?? hwEnvelope.numCtx, hwEnvelope.numCtx),
          num_batch: hwEnvelope.numBatch,
          num_thread: hwEnvelope.numThread,
          ...(hwEnvelope.numGpu > 0 ? { num_gpu: hwEnvelope.numGpu } : {}),
        },
        stream: perfCfg.streamEnabled,
      };

      // Outflow token limit removed: omit num_predict so Ollama generates until natural EOS.

      if (hasTools) {
        payload.tools = options.tools;
      } else if (isJson) {
        payload.format = 'json';
      }

      const isSocketError = (e: any) => {
        if (combinedSignal?.aborted) return false;
        const msg = String(e?.message || '').toLowerCase();
        const code = String(e?.code ?? '').toLowerCase();
        const causeMsg = String(e?.cause?.message || '').toLowerCase();
        return (
          msg.includes('terminated') ||
          msg.includes('other side closed') ||
          msg.includes('und_err_socket') ||
          msg.includes('fetch failed') ||
          msg.includes('socket hung up') ||
          msg.includes('econnreset') ||
          msg.includes('econnrefused') ||
          causeMsg.includes('terminated') ||
          causeMsg.includes('other side closed') ||
          causeMsg.includes('und_err_socket') ||
          causeMsg.includes('fetch failed') ||
          causeMsg.includes('econnrefused') ||
          code === 'und_err_socket' ||
          code === 'econnreset' ||
          code === 'econnrefused'
        );
      };

      let attempt = 0;
      const maxAttempts = 3;

      while (attempt < maxAttempts) {
        attempt++;
        const attemptController = new AbortController();
        const attemptSignal = combineAbortSignals(combinedSignal, attemptController.signal);
        let receivedAnyOutput = false;
        let headerTimer: NodeJS.Timeout | undefined;
        let ingestionTicker: NodeJS.Timeout | undefined;
        const ingestionStartTime = Date.now();
        try {
          let res: any;
          try {
            if (firstTokenTimeoutMs >= 30_000) {
              emitModelResidencyEvent({
                phase: 'ingesting',
                model: config.ollamaModel,
                agentName: options.agentName,
                promptTokens,
                elapsedMs: 0,
                reason: `Starting prompt ingestion (~${promptTokens} tokens) on ${config.ollamaModel}`,
              });
              ingestionTicker = setInterval(() => {
                const elapsedMs = Date.now() - ingestionStartTime;
                const elapsedSec = Math.round(elapsedMs / 1000);
                console.log(
                  `[Inference] Ingesting prompt (~${promptTokens} tokens, ${elapsedSec}s elapsed) for ${options.agentName || 'Agent'} (${config.ollamaModel})...`
                );
                emitModelResidencyEvent({
                  phase: 'ingesting',
                  model: config.ollamaModel,
                  agentName: options.agentName,
                  promptTokens,
                  elapsedMs,
                  reason: `Ingesting prompt (~${promptTokens} tokens, ${elapsedSec}s elapsed)`,
                });
              }, 30_000);
            }
            headerTimer = setTimeout(() => {
              attemptController.abort(new Error(`PROMPT_INGESTION_TIMEOUT awaiting headers/first-token (${firstTokenTimeoutMs}ms, ~${promptTokens} prompt tokens)`));
            }, firstTokenTimeoutMs);
            res = await ollamaFetchFn(`${host}/api/chat`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              cache: 'no-store',
              body: JSON.stringify(payload),
              signal: attemptSignal,
              ...(!options.fetchImpl && longTimeoutDispatcher ? { dispatcher: longTimeoutDispatcher } : {} as any),
            });
          } catch (fetchErr: any) {
            const isIdleErr =
              attemptController.signal.aborted &&
              !combinedSignal.aborted;
            if (attempt < maxAttempts && (isSocketError(fetchErr) || isIdleErr)) {
              console.warn(`[Inference] Transient fetch/ingestion timeout on attempt ${attempt}/${maxAttempts}, retrying in 2s...`);
              await new Promise(r => setTimeout(r, 2000));
              continue;
            }
            throw fetchErr;
          } finally {
            if (headerTimer) clearTimeout(headerTimer);
            if (ingestionTicker) clearInterval(ingestionTicker);
          }

          if (!res.ok) {
            const errText = await res.text();
            throw new Error(`Ollama inference failed: ${res.statusText} - ${errText}`);
          }

          markTraceTimestamp(options.correlationId, 'headersReceivedAt');
          const reader = res.body?.getReader();
          const decoder = new TextDecoder();
          let accumulatedContent = '';
          const accumulatedToolCalls: ToolCall[] = [];

          const processOllamaLine = (parsed: any) => {
            const content = parsed.message?.content || '';
            if (content) {
              receivedAnyOutput = true;
              if (ttftMs === undefined) {
                ttftMs = Date.now() - requestStartTime;
                markTraceTimestamp(options.correlationId, 'firstTokenAt');
                markTraceTimestamp(options.correlationId, 'firstMeaningfulActionAt');
              }
              accumulatedContent += content;
              if (options.onChunk) {
                options.onChunk(content);
              }
            }
            if (Array.isArray(parsed.message?.tool_calls) && parsed.message.tool_calls.length > 0) {
              receivedAnyOutput = true;
              if (ttftMs === undefined) {
                ttftMs = Date.now() - requestStartTime;
                markTraceTimestamp(options.correlationId, 'firstTokenAt');
                markTraceTimestamp(options.correlationId, 'firstMeaningfulActionAt');
              }
              accumulatedToolCalls.push(
                ...normalizeProviderToolCalls(parsed.message.tool_calls, accumulatedToolCalls.length)
              );
            }
            if (parsed.done) {
              if (typeof parsed.prompt_eval_count === 'number') promptEvalCount = parsed.prompt_eval_count;
              if (typeof parsed.prompt_eval_duration === 'number') promptEvalDurationMs = Math.round(parsed.prompt_eval_duration / 1e6);
              if (typeof parsed.eval_count === 'number') evalCount = parsed.eval_count;
              if (typeof parsed.eval_duration === 'number') evalDurationMs = Math.round(parsed.eval_duration / 1e6);
              if (typeof parsed.load_duration === 'number') loadDurationMs = Math.round(parsed.load_duration / 1e6);
            }
            if (parsed.done_reason) {
              finishReason = parsed.done_reason;
            }
          };

          const readWithIdleWatchdog = async (streamReader: ReadableStreamDefaultReader<Uint8Array>) => {
            const waitMs = receivedAnyOutput ? streamIdleTimeoutMs : firstTokenTimeoutMs;
            let timer: NodeJS.Timeout | undefined;
            try {
              return await Promise.race([
                streamReader.read(),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => {
                    const err = new Error(`STREAM_IDLE_TIMEOUT: no Ollama chunks for ${waitMs}ms`);
                    attemptController.abort(err);
                    reject(err);
                  }, waitMs);
                }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          };

          if (reader) {
            try {
              let buffer = '';
              while (true) {
                const { done, value } = await readWithIdleWatchdog(reader);
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                  if (!line.trim()) continue;
                  try {
                    processOllamaLine(JSON.parse(line));
                  } catch {}
                }
              }
              if (buffer.trim()) {
                try {
                  processOllamaLine(JSON.parse(buffer));
                } catch {}
              }
            } catch (readErr) {
              await reader.cancel().catch(() => {});
              throw readErr;
            } finally {
              reader.releaseLock();
            }
            result = accumulatedContent;
            toolCalls = accumulatedToolCalls;
          } else {
            const data = (await res.json()) as any;
            processOllamaLine(data);
            result = accumulatedContent || data.message?.content || '';
            if (Array.isArray(data.message?.tool_calls) && accumulatedToolCalls.length === 0) {
              toolCalls = normalizeProviderToolCalls(data.message.tool_calls, 0);
            } else {
              toolCalls = accumulatedToolCalls;
            }
          }

          break;
        } catch (streamErr: any) {
          if (combinedSignal?.aborted) {
            throw streamErr;
          }
          const isStallBeforeOutput =
            !receivedAnyOutput &&
            (attemptController.signal.aborted ||
              String(streamErr?.message || '').includes('STREAM_IDLE_TIMEOUT') ||
              String(streamErr?.message || '').includes('PROMPT_INGESTION_TIMEOUT'));
          if (attempt < maxAttempts && ((!receivedAnyOutput && isSocketError(streamErr)) || isStallBeforeOutput)) {
            console.warn(`[Inference] Stream drop/stall (${streamErr.message}) on attempt ${attempt}/${maxAttempts}. Reconnecting in 3s...`);
            await new Promise(r => setTimeout(r, 3000));
            continue;
          }
          throw streamErr;
        }
      }
    } else if (config.provider === 'openai') {
      if (!config.openaiApiKey) {
        throw new Error('OpenAI API Key is not configured.');
      }

      const payload: any = {
        model: config.openaiModel,
        messages: formatMessagesForOpenAI(messages),
        temperature: temp,
      };
      if (options.maxTokens) payload.max_tokens = options.maxTokens;
      if (hasTools) payload.tools = options.tools;
      else if (isJson) payload.response_format = { type: 'json_object' };

      const res = await remoteFetchFn('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.openaiApiKey}`,
        },
        body: JSON.stringify(payload),
        signal: combinedSignal,
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`OpenAI API failed: ${res.statusText} - ${errText}`);
      }

      const data = await res.json();
      ttftMs = Date.now() - requestStartTime;
      markTraceTimestamp(options.correlationId, 'firstTokenAt');
      markTraceTimestamp(options.correlationId, 'firstMeaningfulActionAt');
      const choice = data.choices?.[0];
      const msg = choice?.message || {};
      result = typeof msg.content === 'string' ? msg.content : '';
      if (options.onChunk && result) options.onChunk(result);
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        toolCalls = normalizeProviderToolCalls(msg.tool_calls, 0);
      }
      finishReason = choice?.finish_reason;
    } else if (config.provider === 'anthropic') {
      if (!config.anthropicApiKey) {
        throw new Error('Anthropic API Key is not configured.');
      }

      const systemMessage = messages.find((m) => m.role === 'system');
      const anthropicMessages = formatMessagesForAnthropic(messages);
      const payload: any = {
        model: config.anthropicModel,
        messages: anthropicMessages,
        max_tokens: options.maxTokens ?? 4096,
        temperature: temp,
      };
      if (systemMessage) payload.system = systemMessage.content;
      if (hasTools) payload.tools = convertToolsForAnthropic(options.tools!);

      const res = await remoteFetchFn('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': config.anthropicApiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(payload),
        signal: combinedSignal,
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Anthropic API failed: ${res.statusText} - ${errText}`);
      }

      const data = await res.json();
      ttftMs = Date.now() - requestStartTime;
      markTraceTimestamp(options.correlationId, 'firstTokenAt');
      markTraceTimestamp(options.correlationId, 'firstMeaningfulActionAt');
      const blocks = Array.isArray(data.content) ? data.content : [];
      const textParts: string[] = [];
      const toolBlocks: any[] = [];
      for (const block of blocks) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          textParts.push(block.text);
        } else if (block?.type === 'tool_use') {
          toolBlocks.push({
            id: block.id,
            function: { name: block.name, arguments: block.input || {} },
          });
        }
      }
      result = textParts.join('');
      if (options.onChunk && result) options.onChunk(result);
      if (toolBlocks.length > 0) toolCalls = normalizeProviderToolCalls(toolBlocks, 0);
      finishReason = data.stop_reason;
    } else {
      throw new Error(`Unsupported LLM provider: ${config.provider}`);
    }
  };

  try {
    if (options.skipModelQueue) {
      await executeProviderTurn();
    } else {
      await scheduleModelExecution(
        {
          modelName: targetModelName,
          agentName: options.agentName || 'Agent',
          correlationId: options.correlationId,
          priority: options.priority || 'NORMAL',
          signal: combinedSignal,
        },
        executeProviderTurn
      );
    }
  } catch (execErr: any) {
    markTraceTimestamp(options.correlationId, 'completedAt');
    recordTraceMetrics(options.correlationId, {
      model: targetModelName,
      modelTier: routedTier,
      status: 'FAILED',
      failureReason: execErr?.message || String(execErr),
    });
    throw execErr;
  }

  const durationMs = Date.now() - startTime;
  const resolvedModel = targetModelName;
  const computedTokensPerSec =
    evalCount && evalDurationMs && evalDurationMs > 0
      ? Number((evalCount / (evalDurationMs / 1000)).toFixed(2))
      : undefined;

  recordTraceMetrics(options.correlationId, {
    model: resolvedModel,
    modelTier: routedTier,
    modelLoadMs: loadDurationMs ?? null,
    modelWasResident: loadDurationMs !== undefined ? loadDurationMs < 200 : undefined,
    promptPrefillMs: promptEvalDurationMs ?? null,
    generationMs: evalDurationMs ?? null,
    promptTokens: promptEvalCount,
    generatedTokens: evalCount,
  });

  if (config.provider === 'ollama' && !options.fetchImpl) {
    emitModelResidencyEvent({
      phase: 'loaded',
      model: resolvedModel,
      agentName: options.agentName,
      conversationId: options.conversationId,
      targetModel: resolvedModel,
      durationMs: loadDurationMs ?? 0,
      reason:
        loadDurationMs !== undefined && loadDurationMs >= 200
          ? `Loaded "${resolvedModel}" in ${(loadDurationMs / 1000).toFixed(1)}s`
          : `Model "${resolvedModel}" active in RAM`,
    });
  }

  if (useSsdInferenceCache && inferenceCacheKey && (result.length > 0 || toolCalls.length > 0)) {
    try {
      putSsdCacheEntry({
        bucket: 'llm-responses',
        key: inferenceCacheKey,
        value: {
          content: result,
          toolCalls,
          finishReason,
          promptEvalCount,
          evalCount,
        },
        ttlMs: 3_600_000,
      });
    } catch {}
  }

  console.log('[InferenceTrace]', JSON.stringify({
    provider: config.provider,
    requestedModel: options.model || resolvedModel,
    resolvedModel,
    durationMs,
    ttftMs,
    promptEvalDurationMs,
    evalDurationMs,
    tokensPerSec: computedTokensPerSec,
    outputLength: result.length,
    toolCallCount: toolCalls.length,
    timestamp: new Date().toISOString(),
  }));

  return {
    content: result,
    toolCalls,
    provider: config.provider,
    model: resolvedModel,
    durationMs,
    finishReason,
    telemetry: {
      ttftMs,
      promptEvalCount,
      promptEvalDurationMs,
      evalCount,
      evalDurationMs,
      loadDurationMs,
      tokensPerSec: computedTokensPerSec,
    },
  };
}

/** Module-scoped timer handle for the Ollama background keep-alive heartbeat. */
let ollamaHeartbeatTimer: NodeJS.Timeout | null = null;

/**
 * Starts a 10-second unref'd interval pinging `/api/version` to keep the Ollama loopback
 * connection and daemon warm during long builds.
 */
export function startOllamaKeepAlive(host: string = 'http://127.0.0.1:11434') {
  if (ollamaHeartbeatTimer) return;

  // Active Keep-Alive Heartbeat Daemon: Pings Ollama every 10s to keep TCP socket & process active
  ollamaHeartbeatTimer = setInterval(async () => {
    try {
      await undiciFetch(`${host}/api/version`, {
        method: 'GET',
        signal: AbortSignal.timeout(3000),
        ...(longTimeoutDispatcher ? { dispatcher: longTimeoutDispatcher } : {} as any),
      });
    } catch (e) {
      // Ignore transient ping errors
    }
  }, 10000);
  if (typeof (ollamaHeartbeatTimer as any).unref === 'function') {
    (ollamaHeartbeatTimer as any).unref();
  }
}

/**
 * Stops the active Ollama keep-alive heartbeat interval if running.
 */
export function stopOllamaKeepAlive() {
  if (ollamaHeartbeatTimer) {
    clearInterval(ollamaHeartbeatTimer);
    ollamaHeartbeatTimer = null;
  }
}

