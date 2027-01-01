/**
 * @fileoverview Integration tests for Phase 6 two-tier controlled scope expansion.
 * Verifies bounded Tier A intra-module helper auto-grants, run-level grant caps,
 * audit logging, fail-closed Tier B escalations (control-plane, config, API/schema,
 * cross-module, unowned directories), and VFS `writeVirtualFile` / `loadAuthorizedFileSet` integration.
 */
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import { prisma } from '../../../db';
import { commitAcceptedArtifact } from '../artifact-store';
import { writeVirtualFile } from '../vfs';
import {
  AuthorizedFileSet,
  clearTierAGrantAuditLog,
  getTierAGrantAuditLog,
  loadAuthorizedFileSet,
  MAX_TIER_A_GRANTS_PER_RUN,
  tryAutoGrantIntraModuleHelper,
} from '../workspace-policy';

// Suite covering Tier A bounded helper auto-grants and Tier B fail-closed boundaries
describe('Stage H (Phase 6): Two-Tier Controlled Scope Expansion', () => {
  const convId = `phase6-scope-${Date.now()}`;
  let runId = '';
  let coderStageExecId = '';

  /**
   * Builds a baseline {@link AuthorizedFileSet} fixture with two isolated modules (`billing` and `auth`).
   */
  const baseFileSet = (): AuthorizedFileSet => ({
    architectureImplementationFiles: ['src/modules/billing/invoice.ts', 'src/modules/auth/session.ts'],
    architectureAllFiles: ['package.json', 'src/modules/billing/invoice.ts', 'src/modules/auth/session.ts'],
    blueprintFiles: ['src/modules/billing/invoice.ts', 'src/modules/auth/session.ts'],
    authorizedFiles: ['package.json', 'src/modules/billing/invoice.ts', 'src/modules/auth/session.ts'],
    coderAuthorizedFiles: ['package.json', 'src/modules/billing/invoice.ts', 'src/modules/auth/session.ts'],
    ownerByFile: {
      'src/modules/billing/invoice.ts': 'billing',
      'src/modules/auth/session.ts': 'auth',
    },
    entryPoints: { frontend: null, backend: 'src/modules/billing/invoice.ts' },
    architectureFileSetHash: 'arch-hash',
    blueprintFileSetHash: 'bp-hash',
    authorizedFileSetHash: 'auth-hash',
  });

  beforeEach(() => {
    clearTierAGrantAuditLog();
  });

  after(async () => {
    clearTierAGrantAuditLog();
    await prisma.conversation.deleteMany({ where: { id: convId } }).catch(() => {});
  });

  // Verifies Tier A grants succeed up to MAX_TIER_A_GRANTS_PER_RUN, cap overflow fails closed, and all attempts are audited
  it('auto-grants Tier A intra-module helper inside an owned module directory, enforces cap, and audits', () => {
    const fileSet = baseFileSet();

    for (let i = 1; i <= MAX_TIER_A_GRANTS_PER_RUN; i++) {
      const helperPath = `src/modules/billing/tax-helper-${i}.ts`;
      const res = tryAutoGrantIntraModuleHelper({
        conversationId: convId,
        pipelineRunId: 'run-tier-a',
        stageName: 'Coder',
        requestedPath: helperPath,
        authorizedFileSet: fileSet,
        activeOwnerModule: 'billing',
      });
      assert.strictEqual(res.granted, true);
      assert.strictEqual(res.tier, 'TIER_A_INTRA_MODULE_HELPER');
      assert.strictEqual(res.ownerModule, 'billing');
      assert.ok(fileSet.coderAuthorizedFiles?.includes(helperPath));
    }

    // Grant #6 exceeds MAX_TIER_A_GRANTS_PER_RUN -> must fail closed for Tier B escalation
    const capped = tryAutoGrantIntraModuleHelper({
      conversationId: convId,
      pipelineRunId: 'run-tier-a',
      stageName: 'Coder',
      requestedPath: 'src/modules/billing/tax-helper-overflow.ts',
      authorizedFileSet: fileSet,
      activeOwnerModule: 'billing',
    });
    assert.strictEqual(capped.granted, false);
    assert.strictEqual(capped.tier, 'TIER_B_ESCALATION_REQUIRED');
    assert.strictEqual(capped.escalationType, 'GRANT_CAP_EXCEEDED');

    const audit = getTierAGrantAuditLog(convId, 'run-tier-a');
    assert.strictEqual(audit.length, MAX_TIER_A_GRANTS_PER_RUN + 1);
    assert.strictEqual(audit.filter((a) => a.granted).length, MAX_TIER_A_GRANTS_PER_RUN);
  });

  // Verifies non-implementation, cross-module, protected route/schema, control-plane, and generic root paths escalate as Tier B
  it('fails closed (Tier B escalation required) for cross-module, config, control-plane, API/schema, and root files', () => {
    const fileSet = baseFileSet();

    // 1. Control plane artifact
    const cp = tryAutoGrantIntraModuleHelper({
      conversationId: convId,
      pipelineRunId: 'run-tier-b',
      stageName: 'Coder',
      requestedPath: 'architecture.md',
      authorizedFileSet: fileSet,
    });
    assert.strictEqual(cp.granted, false);
    assert.strictEqual(cp.escalationType, 'CONTROL_PLANE');

    // 2. Config / dependency manifest
    const cfg = tryAutoGrantIntraModuleHelper({
      conversationId: convId,
      pipelineRunId: 'run-tier-b',
      stageName: 'Coder',
      requestedPath: 'tsconfig.json',
      authorizedFileSet: fileSet,
    });
    assert.strictEqual(cfg.granted, false);
    assert.strictEqual(cfg.escalationType, 'CONFIG_OR_DEPENDENCY');

    // 3. API route / schema / auth path
    const api = tryAutoGrantIntraModuleHelper({
      conversationId: convId,
      pipelineRunId: 'run-tier-b',
      stageName: 'Coder',
      requestedPath: 'src/modules/auth/session-guard.ts',
      authorizedFileSet: fileSet,
      activeOwnerModule: 'billing',
    });
    assert.strictEqual(api.granted, false);
    assert.strictEqual(api.escalationType, 'CROSS_MODULE');

    const routeFile = tryAutoGrantIntraModuleHelper({
      conversationId: convId,
      pipelineRunId: 'run-tier-b',
      stageName: 'Coder',
      requestedPath: 'src/app/api/billing/route.ts',
      authorizedFileSet: fileSet,
    });
    assert.strictEqual(routeFile.granted, false);
    assert.strictEqual(routeFile.escalationType, 'API_OR_SCHEMA');

    // 4. Unowned directory / generic root container
    const rootFile = tryAutoGrantIntraModuleHelper({
      conversationId: convId,
      pipelineRunId: 'run-tier-b',
      stageName: 'Coder',
      requestedPath: 'src/unauthorized.ts',
      authorizedFileSet: fileSet,
    });
    assert.strictEqual(rootFile.granted, false);
    assert.strictEqual(rootFile.escalationType, 'UNOWNED_PREFIX');
  });

  // Verifies end-to-end VFS enforcement and persistence of Tier A grants across loadAuthorizedFileSet reloads
  it('integrates Tier A helper auto-grant with VFS writeVirtualFile & loadAuthorizedFileSet', async () => {
    await prisma.conversation.create({
      data: {
        id: convId,
        title: 'Phase 6 VFS Scope Expansion Test',
        status: 'Running',
        currentStage: 'Coder',
        originalPrompt: 'Build billing helper test',
      },
    });
    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: convId,
        state: 'RUNNING',
        currentStage: 'Coder',
      },
    });
    runId = run.id;

    const stageExec = await prisma.stageExecution.create({
      data: {
        conversationId: convId,
        pipelineRunId: runId,
        stageName: 'Coder',
        attempt: 1,
        state: 'RUNNING',
      },
    });
    coderStageExecId = stageExec.id;

    const archMd = [
      '### Tech Stack',
      '- Frontend: None',
      '- Frontend Entry Point: None',
      '- Backend: Node.js',
      '- Backend Entry Point: src/modules/billing/invoice.ts',
      '- Database: None',
      '- ORM: None',
      '- Authentication: None',
      '- Build Tool: TypeScript',
      '- Additional: None',
      '',
      '### Project Folder Structure',
      'project-root/',
      '└── src/',
      '    └── modules/',
      '        └── billing/',
      '            └── invoice.ts',
      '',
      '### Project Files',
      '- src/modules/billing/invoice.ts',
      '',
      '### Modules',
      '**BillingModule**',
      '- Responsibility: Invoicing',
      '- Owned Files: src/modules/billing/invoice.ts',
      '- Depends On: None',
      '- Supports Features: Billing',
      '',
      '### Conventions',
      '- File Naming: camelCase',
    ].join('\n');

    const blueprintMd = [
      '### File: src/modules/billing/invoice.ts',
      '- Owner Module: BillingModule',
      '- Purpose: Invoice generation',
      '- Dependencies: None',
      '- Specs Required: None',
      '- Exports: export function createInvoice',
    ].join('\n');

    await commitAcceptedArtifact({
      conversationId: convId,
      pipelineRunId: runId,
      stage: 'Architect',
      filePath: 'architecture.md',
      content: archMd,
    });
    await commitAcceptedArtifact({
      conversationId: convId,
      pipelineRunId: runId,
      stage: 'Blueprinter',
      filePath: 'blueprint.md',
      content: blueprintMd,
    });

    // Without allowTierAHelperGrant -> VFS rejects non-blueprint helper
    await assert.rejects(
      async () =>
        writeVirtualFile(convId, 'src/modules/billing/tax.ts', 'export const tax = 0.1;', {
          pipelineRunId: runId,
          stageExecutionId: coderStageExecId,
        }),
      /not in approved blueprint authorized file set/
    );

    // With allowTierAHelperGrant -> Tier A helper under same owned BillingModule prefix succeeds
    await writeVirtualFile(convId, 'src/modules/billing/tax.ts', 'export const tax = 0.1;', {
      pipelineRunId: runId,
      stageExecutionId: coderStageExecId,
      allowTierAHelperGrant: true,
      activeOwnerModule: 'BillingModule',
    });

    // Cross-module / unknown directory still fails closed even with allowTierAHelperGrant: true
    await assert.rejects(
      async () =>
        writeVirtualFile(convId, 'src/modules/other/leak.ts', 'export const leak = 1;', {
          pipelineRunId: runId,
          stageExecutionId: coderStageExecId,
          allowTierAHelperGrant: true,
          activeOwnerModule: 'BillingModule',
        }),
      /not in approved blueprint authorized file set/
    );

    // Subsequent loadAuthorizedFileSet recognizes the audited Tier A helper
    const reloaded = await loadAuthorizedFileSet(convId, runId);
    assert.ok(reloaded.coderAuthorizedFiles?.includes('src/modules/billing/tax.ts'));
  });
});
