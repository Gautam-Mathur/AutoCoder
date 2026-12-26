import { NextRequest, NextResponse } from 'next/server';
import { getLLMConfig, invalidateLLMConfigCache } from '@/lib/agents/inference';
import { getAuthenticatedSession } from '@/lib/auth';
import { isMeetingRoomEnabled } from '@/lib/agents/ruflo/meeting-room/config';
import fs from 'fs';
import path from 'path';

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
  meetingRoomEnabled: boolean;
}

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
  meetingRoomEnabled?: boolean;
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
    meetingRoomEnabled: typeof config.meetingRoomEnabled === 'boolean' ? config.meetingRoomEnabled : isMeetingRoomEnabled(),
  };
}

export async function GET(request?: NextRequest) {
  try {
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

export async function POST(request: NextRequest) {
  try {
    const session = await getAuthenticatedSession(request);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const settingsPath = path.join(process.cwd(), 'settings.json');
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
      meetingRoomEnabled: typeof body.meetingRoomEnabled === 'boolean' ? body.meetingRoomEnabled : (existing.meetingRoomEnabled as boolean | undefined),
    };

    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), { encoding: 'utf8', mode: 0o600 });
    invalidateLLMConfigCache();
    return NextResponse.json({ success: true, settings: toPublicLLMSettings(settings) });
  } catch {
    return NextResponse.json({ error: 'Failed to update LLM settings' }, { status: 500 });
  }
}
