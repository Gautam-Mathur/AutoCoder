import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedSession } from '@/lib/auth';
import { getLLMConfig, invalidateLLMConfigCache } from '@/lib/agents/inference';
import { ensureOllamaModelInstalled } from '@/lib/agents/ruflo/runtime/model-runtime';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  try {
    const session = await getAuthenticatedSession(request);
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => ({}));
    const modelName = typeof body.modelName === 'string' ? body.modelName.trim() : '';
    if (!modelName || modelName.length > 120 || /\s/.test(modelName)) {
      return NextResponse.json({ error: 'Invalid model tag supplied.' }, { status: 400 });
    }

    const config = await getLLMConfig(true);
    if (config.provider !== 'ollama') {
      return NextResponse.json({ error: 'Model pull is only supported for Ollama provider.' }, { status: 400 });
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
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
