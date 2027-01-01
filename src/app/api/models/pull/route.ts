/**
 * @file src/app/api/models/pull/route.ts
 * @description API route (`POST /api/models/pull`) that initiates an Ollama model
 * pull and streams progress status updates back to the client as newline-delimited
 * JSON (`application/x-ndjson`).
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedSession } from '@/lib/auth';
import { getLLMConfig, invalidateLLMConfigCache } from '@/lib/agents/inference';
import { ensureOllamaModelInstalled } from '@/lib/agents/ruflo/runtime/model-runtime';

/**
 * Forces dynamic route handling for streaming model pull responses.
 */
export const dynamic = 'force-dynamic';

/**
 * Validates the requested `modelName`, verifies that the configured provider is
 * Ollama, and streams pull progress and completion status via NDJSON.
 *
 * @param request - Incoming Next.js POST request with JSON `{ modelName: string }`.
 * @returns Streaming `application/x-ndjson` response or JSON error (400/401/500).
 */
export async function POST(request: NextRequest) {
  try {
    // Require authenticated user session before pulling models onto the host.
    const session = await getAuthenticatedSession(request);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Validate model tag format: non-empty, <= 120 chars, and no whitespace.
    const body = await request.json().catch(() => ({}));
    const modelName = typeof body.modelName === 'string' ? body.modelName.trim() : '';
    if (!modelName || modelName.length > 120 || /\s/.test(modelName)) {
      return NextResponse.json({ error: 'Invalid model tag supplied.' }, { status: 400 });
    }

    // Refresh LLM configuration to ensure current host and installed-model list.
    const config = await getLLMConfig(true);
    if (config.provider !== 'ollama') {
      return NextResponse.json({ error: 'Model pull is only supported for Ollama provider.' }, { status: 400 });
    }

    const encoder = new TextEncoder();
    // Stream pull progress events as NDJSON lines until completion or cancellation.
    const stream = new ReadableStream({
      async start(controller) {
        /**
         * Enqueues a single serialized JSON line onto the NDJSON response stream.
         */
        const pushLine = (obj: Record<string, unknown>) => {
          controller.enqueue(encoder.encode(`${JSON.stringify(obj)}\n`));
        };
        try {
          pushLine({ status: `Starting pull for "${modelName}"...`, done: false });
          const res = await ensureOllamaModelInstalled({
            host: config.ollamaHost,
            modelName,
            installedModels: config.installedModels,
            autoPull: true,
            signal: request.signal,
            onStatus: (status) => pushLine({ status, done: false }),
          });
          // Invalidate cached LLM config if a new model was downloaded so health reflects it immediately.
          if (res.downloaded) {
            invalidateLLMConfigCache();
          }
          pushLine({
            status: res.downloaded ? `Downloaded "${modelName}"` : `"${modelName}" already installed`,
            downloaded: res.downloaded,
            installed: res.installed,
            done: true,
          });
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          pushLine({ error: message || `Failed to pull "${modelName}"`, done: true });
        } finally {
          controller.close();
        }
      },
    });

    return new NextResponse(stream, {
      status: 200,
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
      },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message || 'Pull failed' }, { status: 500 });
  }
}
