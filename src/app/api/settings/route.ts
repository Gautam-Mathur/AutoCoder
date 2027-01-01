/**
 * @file src/app/api/settings/route.ts
 * @description API route (`/api/settings`) for reading (`GET`) and persisting (`POST`)
 * LLM provider configuration in `settings.json` while redacting raw API keys into
 * boolean `*Configured` flags in responses.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getLLMConfig, invalidateLLMConfigCache } from '@/lib/agents/inference';
import { getAuthenticatedSession } from '@/lib/auth';
import fs from 'fs';
import path from 'path';

/**
 * Redacted public view of LLM provider settings returned to the client UI,
 * exposing boolean indicators instead of raw OpenAI/Anthropic API keys.
 */
export interface PublicLLMSettings {
  provider: string | null;
  ollamaHost: string | null;
  ollamaModel: string | null;
  ollamaModel7b: string | null;
  ollamaModel14b: string | null;
  ollamaModel30b: string | null;
  tierRoutingEnabled: boolean;
  openaiModel: string | null;
  anthropicModel: string | null;
  openaiApiKeyConfigured: boolean;
  anthropicApiKeyConfigured: boolean;
}

/**
 * Projects an internal LLM config object into a `PublicLLMSettings` payload,
 * stripping secret API key values and converting them to configured flags.
 *
 * @param config - Raw LLM configuration object.
 * @returns Sanitized `PublicLLMSettings` safe to serialize in API responses.
 */
export function toPublicLLMSettings(config: {
  provider?: string;
  ollamaHost?: string;
  ollamaModel?: string;
  ollamaModel7b?: string;
  ollamaModel14b?: string;
  ollamaModel30b?: string;
  tierRoutingEnabled?: boolean;
  openaiApiKey?: string;
  openaiModel?: string;
  anthropicApiKey?: string;
  anthropicModel?: string;
}): PublicLLMSettings {
  return {
    provider: config.provider ?? null,
    ollamaHost: config.ollamaHost ?? null,
    ollamaModel: config.ollamaModel ?? null,
    ollamaModel7b: config.ollamaModel7b ?? null,
    ollamaModel14b: config.ollamaModel14b ?? null,
    ollamaModel30b: config.ollamaModel30b ?? null,
    tierRoutingEnabled: config.tierRoutingEnabled !== false,
    openaiModel: config.openaiModel ?? null,
    anthropicModel: config.anthropicModel ?? null,
    openaiApiKeyConfigured: Boolean(config.openaiApiKey && config.openaiApiKey.trim().length > 0),
    anthropicApiKeyConfigured: Boolean(config.anthropicApiKey && config.anthropicApiKey.trim().length > 0),
  };
}

/**
 * Returns the active LLM provider settings with secret API keys redacted.
 *
 * @param request - Optional incoming Next.js GET request.
 * @returns JSON `PublicLLMSettings` or 401/500 error.
 */
export async function GET(request?: NextRequest) {
  try {
    // Require authenticated user session before returning configuration.
    const session = await getAuthenticatedSession(request);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const config = await getLLMConfig();
    return NextResponse.json(toPublicLLMSettings(config));
  } catch {
    return NextResponse.json({ error: 'Failed to retrieve LLM settings' }, { status: 500 });
  }
}

/**
 * Validates and persists allowlisted LLM configuration fields to `settings.json`
 * with `0o600` file permissions, preserves existing API keys when blank, and
 * invalidates the in-memory LLM config cache.
 *
 * @param request - Incoming Next.js POST request with updated LLM settings JSON.
 * @returns JSON `{ success: true, settings }` with redacted public settings.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getAuthenticatedSession(request);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const settingsPath = path.join(process.cwd(), 'settings.json');
    // Load existing persisted settings so omitted or blank fields are preserved.
    let existing: Record<string, unknown> = {};
    if (fs.existsSync(settingsPath)) {
      try {
        existing = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      } catch {
        existing = {};
      }
    }

    // Filter properties to prevent writing arbitrary keys; preserve existing secrets when not explicitly replaced
    const settings = {
      provider: typeof body.provider === 'string' ? body.provider : (existing.provider as string | undefined),
      ollamaHost: typeof body.ollamaHost === 'string' ? body.ollamaHost : (existing.ollamaHost as string | undefined),
      ollamaModel: typeof body.ollamaModel === 'string' ? body.ollamaModel : (existing.ollamaModel as string | undefined),
      ollamaModel7b: typeof body.ollamaModel7b === 'string' ? body.ollamaModel7b : (existing.ollamaModel7b as string | undefined),
      ollamaModel14b: typeof body.ollamaModel14b === 'string' ? body.ollamaModel14b : (existing.ollamaModel14b as string | undefined),
      ollamaModel30b: typeof body.ollamaModel30b === 'string' ? body.ollamaModel30b : (existing.ollamaModel30b as string | undefined),
      tierRoutingEnabled: typeof body.tierRoutingEnabled === 'boolean' ? body.tierRoutingEnabled : (existing.tierRoutingEnabled as boolean | undefined),
      openaiApiKey: typeof body.openaiApiKey === 'string' && body.openaiApiKey.trim() !== '' ? body.openaiApiKey.trim() : (existing.openaiApiKey as string | undefined),
      openaiModel: typeof body.openaiModel === 'string' ? body.openaiModel : (existing.openaiModel as string | undefined),
      anthropicApiKey: typeof body.anthropicApiKey === 'string' && body.anthropicApiKey.trim() !== '' ? body.anthropicApiKey.trim() : (existing.anthropicApiKey as string | undefined),
      anthropicModel: typeof body.anthropicModel === 'string' ? body.anthropicModel : (existing.anthropicModel as string | undefined),
    };

    // Write settings with owner-only permissions (0600) to protect stored API keys.
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 });
    invalidateLLMConfigCache();
    return NextResponse.json({ success: true, settings: toPublicLLMSettings(settings) });
  } catch {
    return NextResponse.json({ error: 'Failed to update LLM settings' }, { status: 500 });
  }
}
