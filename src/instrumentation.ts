export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NODE_ENV !== 'test') {
    const timer = setTimeout(async () => {
      try {
        const { recoverStalledActivePipelines } = await import('@/lib/agents/ruflo/orchestrator');
        await recoverStalledActivePipelines();
      } catch (err) {
        console.error('[Instrumentation] Failed recovering stalled pipelines on boot:', err);
      }
    }, 1500);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }
}
