/**
 * @file Unit tests for RAID+ guardrail resolution and prompt injection.
 * Verifies that shared guardrails are returned for every pipeline stage,
 * unknown agents fail safe, and {@link composeRaidPrompt} embeds every
 * resolved guardrail into `systemPrompt`.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getGuardrailsForAgent,
  GUARDRAIL_POLICY_VERSION,
  SHARED_GUARDRAILS,
} from '../guardrails';
import { composeRaidPrompt } from '../composer';

/** Canonical pipeline stages that receive RAID+ guardrails. */
const STAGES = [
  'Queen',
  'Planner',
  'Architect',
  'System',
  'Designer',
  'Blueprinter',
  'Coder',
  'Tester',
  'Debugger',
  'Security',
  'Reviewer',
];

/** Test suite for {@link getGuardrailsForAgent} and guardrail embedding in composed prompts. */
test('RAID+ guardrails cover shared rules across all stages and embed into composed systemPrompt', () => {
  // Every canonical stage must receive all SHARED_GUARDRAILS
  for (const stageName of STAGES) {
    const rules = getGuardrailsForAgent(stageName, 'EXECUTION');
    assert.ok(rules.length >= SHARED_GUARDRAILS.length, `${stageName} has fewer rules than SHARED_GUARDRAILS`);

    for (const shared of SHARED_GUARDRAILS) {
      assert.ok(rules.includes(shared), `${stageName} missing shared guardrail: ${shared}`);
    }
  }

  // Unknown agent names still fail safe with shared guardrails
  const unknownRules = getGuardrailsForAgent('UnknownStage', 'EXECUTION');
  assert.ok(unknownRules.length >= SHARED_GUARDRAILS.length);
  for (const shared of SHARED_GUARDRAILS) {
    assert.ok(unknownRules.includes(shared));
  }

  // Composed prompt includes every resolved guardrail and policy version
  const composed = composeRaidPrompt({
    agentName: 'Coder',
    mode: 'EXECUTION',
    role: 'Senior Software Implementation Engineer',
    identity: 'Implements one authorized file at a time against accepted contracts and live workspace evidence.',
    specialization: 'TypeScript',
    autonomyTier: 'autonomous_30b',
    action: 'Implement src/app/page.tsx',
  });

  assert.equal(composed.policyVersion, GUARDRAIL_POLICY_VERSION);
  for (const rule of getGuardrailsForAgent('Coder', 'EXECUTION')) {
    assert.ok(composed.systemPrompt.includes(rule), `systemPrompt missing guardrail: ${rule}`);
  }
});
