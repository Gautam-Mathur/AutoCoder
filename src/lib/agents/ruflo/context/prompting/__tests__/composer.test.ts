/**
 * @file Unit tests verifying RAID+ prompt section placement between `systemPrompt` and `userPrompt`.
 * Confirms Role/Guardrails/Core Guidelines stay in the static system prefix while Action,
 * Task Guidelines, and provenance-tagged data sections reside in the dynamic user prompt.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { composeRaidPrompt } from '../composer';
import { selectTaskGuidelines } from '../guidelines';

/** Test suite for {@link composeRaidPrompt} structural separation and provenance formatting. */
describe('RAID+ Composer Architecture', () => {
  /** Verifies static system vs dynamic user placement and JS syntax rule injection. */
  it('separates Role + Guardrails + Core Guidelines into systemPrompt and Action + Task Guidelines + Provenance Data into userPrompt', () => {
    const result = composeRaidPrompt({
      agentName: 'Coder',
      mode: 'EXECUTION',
      role: 'Senior Software Implementation Engineer',
      identity: 'Implements one authorized file against verified contracts.',
      specialization: 'Source code synthesis',
      roleBoundaries: ['Implements workspace files'],
      autonomyTier: 'autonomous_30b',
      baseSystemPrompt: 'Return complete source code for the active target file.',
      action: 'Implement src/utils/math.js',
      taskGuidelines: selectTaskGuidelines({
        agentName: 'Coder',
        mode: 'EXECUTION',
        targetFile: 'src/utils/math.js',
        attempt: 1,
      }),
      provenanceSections: [
        { label: 'REQUIREMENTS', tier: 'USER_REQUIREMENT', content: 'FR-001: Provide sum helper.' },
        { label: 'DEFAULTS', tier: 'AGENT_ASSUMPTION', content: 'Use ESM exports.' },
      ],
    });

    assert.ok(result.systemPrompt.includes('[R — ROLE]\nAgent: Coder'));
    assert.ok(result.systemPrompt.includes('Identity & Decision Perspective: Implements one authorized file'));
    assert.ok(result.systemPrompt.includes('[I — STAGE CONTRACT]'));
    assert.ok(result.systemPrompt.includes('[I — MANDATORY GUARDRAILS]'));
    assert.ok(result.systemPrompt.includes('[I — CORE MODE GUIDELINES (EXECUTION)]'));
    assert.strictEqual(result.systemPrompt.includes('src/utils/math.js'), false);

    assert.ok(result.userPrompt.includes('=== [A] ACTION ===\nImplement src/utils/math.js'));
    assert.ok(result.userPrompt.includes('=== [I] TASK GUIDELINES ==='));
    assert.ok(result.userPrompt.includes('JavaScript Syntax Rule'));
    assert.ok(result.userPrompt.includes('=== REQUIREMENTS [USER_REQUIREMENT | IMMUTABLE] ==='));
    assert.ok(result.userPrompt.includes('=== DEFAULTS [AGENT_ASSUMPTION | OVERRIDABLE] ==='));
  });
});
