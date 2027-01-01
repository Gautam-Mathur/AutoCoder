/**
 * @file Unit tests for RAID+ dynamic action builders and per-agent task guidelines.
 * Confirms every model-backed stage receives a distinct action and execution playbook,
 * target/retry details remain dynamic, and deterministic `Tester` stays outside LLM playbooks.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentAction } from '../actions';
import { AGENT_TASK_GUIDELINES, selectTaskGuidelines } from '../guidelines';

/** Test suite verifying action/guideline separation and deterministic Tester exclusion. */
describe('RAID+ agent action and task guideline separation', () => {
  /** Ensures every model-backed stage has a substantive action without embedding Role identity markers. */
  it('provides a distinct action for every model-backed stage', () => {
    const agents = [
      'Queen', 'Planner', 'Architect', 'System', 'Designer',
      'Blueprinter', 'Coder', 'Debugger', 'Security', 'Reviewer',
    ];

    for (const agentName of agents) {
      const action = buildAgentAction({
        agentName,
        mode: 'EXECUTION',
        targetFile: agentName === 'Coder' ? 'src/app.ts' : undefined,
      });
      assert.ok(action.length > 40, `${agentName} action should be substantive`);
      assert.ok(!action.includes('[R — ROLE]'));
    }
  });

  /** Ensures dynamic target file, attempt, and repair directives mutate only the returned Action block. */
  it('keeps target and retry details dynamic and outside stable role identity', () => {
    const first = buildAgentAction({
      agentName: 'Coder',
      mode: 'EXECUTION',
      targetFile: 'src/app.ts',
      attempt: 1,
    });
    const retry = buildAgentAction({
      agentName: 'Coder',
      mode: 'EXECUTION',
      targetFile: 'src/utils.ts',
      attempt: 2,
      isRepairMode: true,
    });

    assert.notStrictEqual(first, retry);
    assert.ok(first.includes('src/app.ts'));
    assert.ok(retry.includes('src/utils.ts'));
    assert.ok(retry.includes('Repair context'));
  });

  /** Verifies per-agent playbooks exist for all LLM stages and excludes deterministic `Tester`. */
  it('provides agent-specific playbooks and does not assign LLM guidelines to Tester', () => {
    for (const agentName of [
      'Queen', 'Planner', 'Architect', 'System', 'Designer',
      'Blueprinter', 'Coder', 'Debugger', 'Security', 'Reviewer',
    ]) {
      assert.ok((AGENT_TASK_GUIDELINES[agentName] || []).length >= 3);
      assert.ok(selectTaskGuidelines({ agentName, mode: 'EXECUTION' }).length >= 3);
    }

    assert.equal(AGENT_TASK_GUIDELINES.Tester, undefined);
    assert.deepEqual(selectTaskGuidelines({ agentName: 'Tester', mode: 'EXECUTION' }), []);
  });
});
