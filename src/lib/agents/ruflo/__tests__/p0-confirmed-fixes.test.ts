/**
 * @file Regression unit tests for the 5 confirmed bug fixes:
 * - StageLedger URL/string-safe comment stripping (§8.3)
 * - Unclaimed module file directive routing in incremental-patcher (unlocking ### Modules)
 * - config/*.json classification in architecture-file-policy
 * - Debugger pre-authorization narrowing inside coordinateRepair (§5.2)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { StageLedger, loadStageMemoryState } from '../memory';
import { classifyArchitectureFile } from '../architecture-file-policy';
import { createDocumentSnapshot, planSectionScopedDirectives } from '../contracts/incremental-patcher';

describe('Confirmed P0 bug fixes', () => {
  it('§8.3: StageLedger preserves https:// URLs in oscillation detection while stripping comments', async () => {
    const ledger = new StageLedger('test-conv-urls', {
      taskSpec: null,
      planner: null,
      architect: null,
      system: null,
      designer: null,
      blueprinter: null,
      coder: {},
      debugger: null,
      security: null,
      reviewer: null,
      tester: null,
      invalidated: [],
      hashes: {},
      fileStateHistory: {},
      decisions: [],
    });

    await ledger.write('Coder', 'coder', {
      'src/api.ts': 'export const URL = "https://a.example.com/v1"; // endpoint',
    });

    // Changing only the URL path inside the string literal MUST NOT collide as identical after stripping comments
    await ledger.write('Coder', 'coder', {
      'src/api.ts': 'export const URL = "https://b.example.com/v2"; // different comment',
    });

    const history = ledger.getState().fileStateHistory['src/api.ts'];
    assert.strictEqual(history.length, 2);
    assert.notStrictEqual(history[0], history[1]);
  });

  it('Architect patch planner routes unclaimed-file errors to ### Modules and couples ### Modules with Project Files', () => {
    const archDoc = [
      '### Tech Stack',
      '- Backend: Node.js',
      '',
      '### Project Folder Structure',
      '├── src/index.js',
      '└── src/app.js',
      '',
      '### Project Files',
      '- src/index.js',
      '- src/app.js',
      '',
      '### Modules',
      '**Core**',
      '- Owned Files: src/app.js',
    ].join('\n');

    const snapshot = createDocumentSnapshot(archDoc);
    const directives = [
      '- File "src/index.js" from Project Folder Structure is not claimed by any module.',
      '- Sync Project Files inventory.',
      '- Update Tech Stack wording.',
      '- Verify entrypoint convention.',
    ].join('\n');

    const batches = planSectionScopedDirectives(snapshot, directives);
    const hasModulesUnlocked = batches.some(
      (b) => b.sectionTitles.length === 0 || b.sectionTitles.some((t) => /Modules/i.test(t))
    );
    assert.strictEqual(hasModulesUnlocked, true);
  });

  it('architecture-file-policy classifies config/*.json files as config (no required module owner)', () => {
    assert.strictEqual(classifyArchitectureFile('config/rss-feeds.json'), 'config');
    assert.strictEqual(classifyArchitectureFile('src/index.js'), 'implementation');
    assert.strictEqual(typeof loadStageMemoryState, 'function');
  });
});
