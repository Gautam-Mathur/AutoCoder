/**
 * @file Process-local cache for precompiled deterministic RAID+ system prompt prefixes.
 * Keeps `systemPrompt` strings memoized per `(agentName, mode, toolsSignature, contentDigest)`
 * to eliminate redundant string concatenation and preserve KV prefix cache stability.
 */
import crypto from 'crypto';

/** Global singleton backing the prompt prefix cache across Next.js/module reloads. */
const globalPrefixCache = global as unknown as {
  __autocoderPromptPrefixCache?: Map<string, string>;
};

/** Returns the singleton in-memory map of precompiled system prompt prefixes. */
function getPrefixCache(): Map<string, string> {
  if (!globalPrefixCache.__autocoderPromptPrefixCache) {
    globalPrefixCache.__autocoderPromptPrefixCache = new Map();
  }
  return globalPrefixCache.__autocoderPromptPrefixCache;
}

/**
 * Section 5: Precompiles stable, deterministic system prompt prefixes keyed by agent & tool config.
 * Keeping system prompts byte-for-byte stable lets Ollama/llama.cpp reuse its KV prefix cache across turns!
 */
export function getPrecompiledSystemPrompt(params: {
  agentName: string;
  mode?: 'EXECUTION';
  basePrompt: string;
  constraintsBlock?: string;
  toolsSignature?: string;
  toolsGuidance?: string;
}): string {
  const key = `${params.agentName}::${params.mode || 'EXECUTION'}::${params.toolsSignature || 'notools'}::${crypto
    .createHash('md5')
    .update(`${params.basePrompt}|${params.constraintsBlock || ''}|${params.toolsGuidance || ''}`)
    .digest('hex')
    .slice(0, 12)}`;

  const cache = getPrefixCache();
  const cached = cache.get(key);
  if (cached) return cached;

  const built = [params.basePrompt, params.constraintsBlock || '', params.toolsGuidance || '']
    .filter(Boolean)
    .join('\n\n');

  // Bound cache to ~65 entries with FIFO eviction to prevent unbounded memory growth
  if (cache.size > 64) {
    const firstKey = cache.keys().next().value;
    if (firstKey) cache.delete(firstKey);
  }
  cache.set(key, built);
  return built;
}
