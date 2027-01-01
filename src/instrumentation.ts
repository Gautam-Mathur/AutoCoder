/**
 * @fileoverview Next.js server instrumentation hook executed on application startup.
 * Schedules non-blocking recovery of any pipelines left in an Active state across restarts.
 */

/**
 * Next.js instrumentation entry point.
 * Defers stalled pipeline recovery by 1.5s in non-test Node.js runtimes so server boot isn't blocked.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NODE_ENV !== 'test') {
    const timer = setTimeout(async () => {
      try {
        const { recoverStalledActivePipelines } = await import('@/lib/agents/ruflo/pipeline-recovery');
        await recoverStalledActivePipelines();
      } catch (err) {
        console.error('[Instrumentation] Failed recovering stalled pipelines on boot:', err);
      }
    }, 1500);
    // Allow process shutdown without waiting for the recovery timer
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }
}
