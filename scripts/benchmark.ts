/**
 * @file scripts/benchmark.ts
 * @description End-to-end benchmark harness for the Autocoder multi-agent orchestrator.
 * Creates benchmark conversations in SQLite and measures total execution time across
 * representative full-stack application prompts.
 */

import { runOrchestrator } from '../src/lib/agents/ruflo/orchestrator';
import { prisma } from '../src/lib/db';

/**
 * Executes the predefined benchmark suite sequentially against `runOrchestrator`,
 * persisting a new `Conversation` row per benchmark and logging elapsed duration.
 */
async function runBenchmark() {
  // Representative prompts covering full-stack CRUD and analytics UI generation.
  const benchmarks = [
    { name: 'todo-crud', prompt: 'Build a full stack Todo CRUD web application with task categories, filter by status, and local storage persistence.' },
    { name: 'dashboard', prompt: 'Build an interactive analytics dashboard web app with charts, key metric cards, and responsive layout.' },
  ];

  console.log('=== AUTOCODER PIPELINE BENCHMARK HARNESS ===\n');

  for (const item of benchmarks) {
    console.log(`[START BENCHMARK] ${item.name}`);
    // Create a fresh conversation anchored at the initial Queen stage.
    const conversation = await prisma.conversation.create({
      data: {
        title: `Benchmark: ${item.name}`,
        status: 'Active',
        currentStage: 'Queen',
        originalPrompt: item.prompt,
      },
    });

    const startTime = Date.now();
    try {
      // Run the full orchestrator pipeline and echo high-level stage transition events.
      await runOrchestrator(
        conversation.id,
        item.prompt,
        (evt) => {
          if (evt.type === 'STAGE_START' || evt.type === 'PIPELINE_COMPLETE') {
            console.log(`  [${evt.agent || 'SYSTEM'}] ${evt.message}`);
          }
        }
      );
      const durationMs = Date.now() - startTime;
      console.log(`✅ Benchmark "${item.name}" completed in ${(durationMs / 1000).toFixed(2)}s\n`);
    } catch (e: any) {
      // Log per-benchmark failures without aborting remaining benchmark cases.
      console.error(`❌ Benchmark "${item.name}" failed: ${e.message}\n`);
    }
  }

  process.exit(0);
}

// Entrypoint guard: exit non-zero if top-level setup or DB connection throws.
runBenchmark().catch((err) => {
  console.error('Benchmark error:', err);
  process.exit(1);
});
