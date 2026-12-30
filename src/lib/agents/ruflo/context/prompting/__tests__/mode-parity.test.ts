import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_DEFS } from '../../../agents';
import { getRegisteredAgentDirectory } from '../../../meeting-room/directory';
import { composeRaidPrompt } from '../composer';

describe('RAID+ Mode Parity & Canonical Directory', () => {
  it('derives Meeting Room directory directly from AGENT_DEFS with consistent role & specialization', () => {
    const directory = getRegisteredAgentDirectory();
    assert.strictEqual(directory.length, Object.keys(AGENT_DEFS).length);
    for (const entry of directory) {
      const def = AGENT_DEFS[entry.agentName];
      assert.ok(def);
      assert.strictEqual(entry.role, def.role);
      assert.strictEqual(entry.specialization, def.specialization);
      assert.deepStrictEqual(entry.tools, def.tools);
      assert.strictEqual(entry.modelTier, def.modelTier ?? null);
    }
  });

  it('keeps Role & Shared Guardrails aligned between EXECUTION and COLLABORATION modes without cross-mode prefix collisions', () => {
    const def = AGENT_DEFS.Architect;
    const execPrompt = composeRaidPrompt({
      agentName: 'Architect',
      mode: 'EXECUTION',
      role: def.role,
      specialization: def.specialization,
      roleBoundaries: def.roleBoundaries,
      autonomyTier: def.autonomyTier,
      action: 'Generate architecture.md',
    });
    const collabPrompt = composeRaidPrompt({
      agentName: 'Architect',
      mode: 'COLLABORATION',
      role: def.role,
      specialization: def.specialization,
      roleBoundaries: def.roleBoundaries,
      autonomyTier: def.autonomyTier,
      action: 'Discuss module partition',
    });

    assert.ok(execPrompt.systemPrompt.includes(def.role));
    assert.ok(collabPrompt.systemPrompt.includes(def.role));
    assert.ok(execPrompt.systemPrompt.includes('Evidence over assumption'));
    assert.ok(collabPrompt.systemPrompt.includes('Evidence over assumption'));
    assert.notStrictEqual(execPrompt.systemPrefixHash, collabPrompt.systemPrefixHash);
  });
});
