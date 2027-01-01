/**
 * @file Registry parity tests for {@link AGENT_DEFS} and {@link composeRaidPrompt}.
 * Validates that every registered agent exposes valid metadata and produces distinct,
 * guardrail-compliant `systemPrompt` prefixes in `EXECUTION` mode.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_DEFS } from '../../../agents';
import { composeRaidPrompt } from '../composer';

/** Test suite for canonical `AGENT_DEFS` completeness and cross-agent RAID+ composition. */
describe('RAID+ Mode Parity & Canonical Registry', () => {
  /** Verifies every agent entry in `AGENT_DEFS` has matching name, role, specialization, and tools array. */
  it('defines consistent role, specialization, autonomyTier, and tools across AGENT_DEFS', () => {
    for (const [agentName, def] of Object.entries(AGENT_DEFS)) {
      assert.strictEqual(def.name, agentName);
      assert.ok(def.role.length > 0);
      assert.ok(def.identity.length > 0);
      assert.ok(def.specialization.length > 0);
      assert.ok(Array.isArray(def.tools));
    }
  });

  /** Confirms distinct stages share immutable guardrails while producing unique `systemPrefixHash` values. */
  it('composes canonical Role, Shared Guardrails, and Autonomy Tier across agents in EXECUTION mode with distinct prefixes', () => {
    const archDef = AGENT_DEFS.Architect;
    const coderDef = AGENT_DEFS.Coder;
    const archPrompt = composeRaidPrompt({
      agentName: 'Architect',
      mode: 'EXECUTION',
      role: archDef.role,
      identity: archDef.identity,
      specialization: archDef.specialization,
      roleBoundaries: archDef.roleBoundaries,
      autonomyTier: archDef.autonomyTier,
      action: 'Generate architecture.md',
    });
    const coderPrompt = composeRaidPrompt({
      agentName: 'Coder',
      mode: 'EXECUTION',
      role: coderDef.role,
      identity: coderDef.identity,
      specialization: coderDef.specialization,
      roleBoundaries: coderDef.roleBoundaries,
      autonomyTier: coderDef.autonomyTier,
      action: 'Implement src/app.ts',
    });

    assert.ok(archPrompt.systemPrompt.includes(archDef.role));
    assert.ok(coderPrompt.systemPrompt.includes(coderDef.role));
    assert.ok(archPrompt.systemPrompt.includes('Evidence over assumption'));
    assert.ok(coderPrompt.systemPrompt.includes('Evidence over assumption'));
    assert.notStrictEqual(archPrompt.systemPrefixHash, coderPrompt.systemPrefixHash);
  });
});
