/**
 * @file Regression tests verifying Ollama KV prefix cache stability for RAID+ prompts.
 * Ensures `systemPrompt` and `systemPrefixHash` remain byte-identical across different
 * target files, actions, retry attempts, and repair modes for the `Coder` stage.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_DEFS } from '../../../agents';
import { composeRaidPrompt } from '../composer';
import { selectTaskGuidelines } from '../guidelines';

/** Test suite verifying KV prefix immutability across Coder invocations. */
describe('RAID+ Ollama KV Prefix Stability', () => {
  /** Confirms distinct targetFiles/attempts mutate only `userPrompt` while keeping `systemPrompt` identical. */
  it('produces byte-identical systemPrompt across different targetFiles, actions, and retry attempts for Coder (30B)', () => {
    const def = AGENT_DEFS.Coder;
    const p1 = composeRaidPrompt({
      agentName: 'Coder',
      mode: 'EXECUTION',
      role: def.role,
      identity: def.identity,
      specialization: def.specialization,
      roleBoundaries: def.roleBoundaries,
      autonomyTier: def.autonomyTier,
      baseSystemPrompt: def.systemPrompt,
      toolsSignature: def.tools.join(','),
      staticToolsGuidance: '=== WORKSPACE TOOLS ENABLED (SCOPED TO ACTIVE TARGET FILE) ===',
      action: 'Execute Coder stage for "src/app/page.tsx".',
      taskGuidelines: selectTaskGuidelines({
        agentName: 'Coder',
        mode: 'EXECUTION',
        targetFile: 'src/app/page.tsx',
        attempt: 1,
      }),
    });

    const p2 = composeRaidPrompt({
      agentName: 'Coder',
      mode: 'EXECUTION',
      role: def.role,
      identity: def.identity,
      specialization: def.specialization,
      roleBoundaries: def.roleBoundaries,
      autonomyTier: def.autonomyTier,
      baseSystemPrompt: def.systemPrompt,
      toolsSignature: def.tools.join(','),
      staticToolsGuidance: '=== WORKSPACE TOOLS ENABLED (SCOPED TO ACTIVE TARGET FILE) ===',
      action: 'Execute Coder stage for "src/utils/format.js".',
      taskGuidelines: selectTaskGuidelines({
        agentName: 'Coder',
        mode: 'EXECUTION',
        targetFile: 'src/utils/format.js',
        attempt: 2,
        isRepairMode: true,
      }),
    });

    assert.strictEqual(p1.systemPrompt, p2.systemPrompt);
    assert.strictEqual(p1.systemPrefixHash, p2.systemPrefixHash);
    assert.notStrictEqual(p1.userPrompt, p2.userPrompt);
    assert.strictEqual(p1.systemPrompt.includes('src/app/page.tsx'), false);
    assert.strictEqual(p2.systemPrompt.includes('src/utils/format.js'), false);
  });
});
