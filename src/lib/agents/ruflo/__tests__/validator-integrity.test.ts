import { describe, it } from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import { prisma } from '../../../db';
import { parseArchitecture } from '../architecture-parser';
import { validateArchitectureArtifact } from '../spec-contract';
import { validateStageCandidate } from '../stage-acceptance';
import { ARCHITECT_SCHEMA } from '../contracts/schemas/architect';
import {
  classifyValidationFailures,
  evaluateValidationDependencies,
  getArtifactRevisions,
  investigateOwnedFilesError,
  recordArtifactRevision,
  recordCorrectionAndRevalidation,
  runChallengeResolutionCycle,
  validateProposedCorrectionNoCosmeticFix,
} from '../meeting-room';

describe('Validator Integrity & Contract Stability (Sections 1–10)', () => {
  const validBase = `### Tech Stack
- **Frontend**: Next.js App Router
- **Frontend Entry Point**: src/app/page.tsx
- **Backend**: Next.js API Routes
- **Backend Entry Point**: src/app/api/auth/route.ts
- **Database**: SQLite
- **ORM**: Prisma
- **Authentication**: JWT
- **Build Tool**: Next.js
- **Additional**: None

### Project Folder Structure
project-root/
├── src/
│   ├── app/
│   │   ├── page.tsx
│   │   └── api/
│   │       └── auth/
│   │           └── route.ts
│   └── lib/
│       └── auth.ts

### Project Files
- src/app/page.tsx
- src/app/api/auth/route.ts
- src/lib/auth.ts

### Modules
**Frontend Module**
- Responsibility: Renders UI pages
- Owned Files: src/app/page.tsx
- Depends On: Authentication Module
- Supports Features: Dashboard

**Authentication Module**
- Responsibility: Handles JWT authentication and session validation
- Owned Files: src/lib/auth.ts, src/app/api/auth/route.ts
- Depends On: None
- Supports Features: Authentication

### Conventions
- **File Naming**: camelCase`;

  const makeConvo = async (title: string) => {
    const id = `valint-${crypto.randomUUID()}`;
    await prisma.conversation.create({
      data: {
        id,
        title,
        status: 'Active',
        currentStage: 'Architect',
      },
    });
    return id;
  };

  it('1. accepts a valid artifact with all required fields per authoritative ARCHITECT_SCHEMA', () => {
    const res = validateArchitectureArtifact(validBase);
    assert.strictEqual(res.valid, true, `Expected valid artifact to pass, got: ${res.errors.join('; ')}`);
    assert.ok(ARCHITECT_SCHEMA.moduleContract.requiredFields.includes('Responsibility'));
    assert.ok(ARCHITECT_SCHEMA.moduleContract.requiredFields.includes('Owned Files'));
  });

  it('2. rejects a genuinely missing mandatory field and classifies it as ARTIFACT_STRUCTURE_VIOLATION', () => {
    const missingOwned = validBase.replace(
      '- Owned Files: src/lib/auth.ts, src/app/api/auth/route.ts\n',
      ''
    );
    const res = validateArchitectureArtifact(missingOwned);
    assert.strictEqual(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes('Authentication Module') && e.includes('Owned Files')));

    const classified = classifyValidationFailures({
      stageName: 'Architect',
      errors: res.errors,
      candidateContent: missingOwned,
    });
    assert.strictEqual(classified[0].category, 'ARTIFACT_STRUCTURE_VIOLATION');
    assert.strictEqual(classified[0].recommendedFixTarget, 'ARTIFACT');
  });

  it('3. accepts an artifact when optional fields (Depends On, Supports Features) are omitted cleanly', () => {
    const omittedOptional = validBase
      .replace('- Depends On: Authentication Module\n', '')
      .replace('- Supports Features: Dashboard\n', '')
      .replace('- Depends On: None\n', '')
      .replace('- Supports Features: Authentication\n', '');

    const res = validateArchitectureArtifact(omittedOptional);
    assert.strictEqual(
      res.valid,
      true,
      `Omitting optional fields must pass cleanly, got: ${res.errors.join('; ')}`
    );
  });

  it('4. accepts equivalent valid formatting: bold field labels (**Owned Files**:) and multi-line bullet lists', () => {
    const boldAndMultiline = validBase
      .replace(
        '- Owned Files: src/app/page.tsx',
        '- **Owned Files**:\n  - src/app/page.tsx'
      )
      .replace(
        '- Owned Files: src/lib/auth.ts, src/app/api/auth/route.ts',
        '- **Owned Files**:\n  - src/lib/auth.ts\n  - src/app/api/auth/route.ts'
      )
      .replace('- Responsibility: Handles JWT authentication and session validation', '- **Responsibility**: Handles JWT authentication and session validation');

    const parsed = parseArchitecture(boldAndMultiline);
    assert.deepStrictEqual(parsed.parserErrors, [], `Expected 0 parser errors, got: ${parsed.parserErrors.join('; ')}`);

    const res = validateArchitectureArtifact(boldAndMultiline);
    assert.strictEqual(res.valid, true, `Equivalent formatting failed: ${res.errors.join('; ')}`);
  });

  it('5. classifies an undocumented parser expectation as PARSER_DEFECT and blocks blind artifact retries', async () => {
    const conversationId = await makeConvo('Undocumented Parser Expectation');
    const cycle = await runChallengeResolutionCycle({
      conversationId,
      stageName: 'Architect',
      validationErrors: [
        'Architecture Parser Error: Undocumented parser expectation rejected valid camelCase section ordering',
      ],
      candidateContent: validBase,
      skipAutonomousLLM: true,
    });

    assert.strictEqual(cycle.classifications[0].category, 'PARSER_DEFECT');
    assert.strictEqual(cycle.queenDetermination, 'FIX_VALIDATOR_CONTRACT');
    assert.strictEqual(cycle.correctionTarget, 'PARSER');
    assert.strictEqual(cycle.allowRetry, false, 'Blind artifact retry must halt when parser is defective');
  });

  it('6. detects a parser defect rejecting valid schema-compliant field formatting (optional field or bold field)', () => {
    const fakeParserRejection = classifyValidationFailures({
      stageName: 'Architect',
      errors: [
        'Architecture Parser Error: Unknown module field "**Owned Files**"',
        'Architecture Parser Error: Module "Authentication Module" missing "- Supports Features:"',
      ],
      candidateContent: validBase.replace('- Owned Files:', '- **Owned Files**:'),
    });

    assert.strictEqual(fakeParserRejection[0].category, 'PARSER_DEFECT');
    assert.strictEqual(fakeParserRejection[0].blocksBlindRetry, true);
    assert.strictEqual(fakeParserRejection[1].category, 'CONTRACT_DEFECT');
    assert.strictEqual(fakeParserRejection[1].recommendedFixTarget, 'VALIDATION_CONTRACT');
  });

  it('7. detects REGRESSION (Category F) when a previously passing check fails after a subsequent edit', () => {
    const depBefore = evaluateValidationDependencies({
      errors: ['Architecture Parser Error: Module "Authentication Module" has no "- Owned Files:" entries.'],
    });
    assert.strictEqual(depBefore.nodes.requirements_alignment.status, 'PASSED');
    assert.strictEqual(depBefore.nodes.downstream_compatibility.status, 'BLOCKED_BY_DEPENDENCY');

    // Now simulate fixing Owned Files while inadvertently regressing requirements_alignment
    const regressionClassification = classifyValidationFailures({
      stageName: 'Architect',
      errors: ['Architect Specification Contradiction: Authentication contradiction across specification artifacts.'],
      candidateContent: validBase.replace('**Authentication**: JWT', '**Authentication**: None'),
      upstreamArtifacts: {
        'plan.md': '- Authentication: Server authentication = required (JWT)',
        'requirements.md': 'User must log in with JWT',
      },
      previouslyPassedChecks: ['requirements_alignment'],
    });

    assert.strictEqual(regressionClassification[0].category, 'REGRESSION');
  });

  it('8. blocks repeated identical no-op retries and cosmetic placeholder fixes', async () => {
    const conversationId = await makeConvo('No-op & Cosmetic Guard');
    const badArch = validBase.replace(
      '- Owned Files: src/lib/auth.ts, src/app/api/auth/route.ts',
      '- Owned Files: None'
    );

    const cosmeticCheck = validateProposedCorrectionNoCosmeticFix({
      stageName: 'Architect',
      previousContent: badArch,
      revisedContent: badArch.replace('- Owned Files: None', '- Owned Files: TBD'),
      upstreamArtifacts: {
        'plan.md': 'Server authentication = required (JWT)',
        'requirements.md': 'User must log in',
      },
    });
    assert.strictEqual(cosmeticCheck.allowed, false);
    assert.ok(cosmeticCheck.violations.length >= 1);

    // Dropping Authentication Module when upstream demands auth is also a blocked cosmetic fix
    const droppedModuleArch = validBase.replace(
      /\*\*Authentication Module\*\*[\s\S]*?(?=### Conventions)/,
      ''
    );
    const dropCheck = validateProposedCorrectionNoCosmeticFix({
      stageName: 'Architect',
      previousContent: validBase,
      revisedContent: droppedModuleArch,
      upstreamArtifacts: {
        'plan.md': 'Server authentication = required (JWT)',
        'requirements.md': 'User must log in',
      },
    });
    assert.strictEqual(dropCheck.allowed, false);
    assert.ok(dropCheck.violations.some((v) => v.includes('Removed "Authentication Module"')));

    // Identical content cycle check halts duplicate retry
    const first = await runChallengeResolutionCycle({
      conversationId,
      stageName: 'Architect',
      validationErrors: ['Architecture Parser Error: Module "Authentication Module" has no "- Owned Files:" entries.'],
      candidateContent: badArch,
      skipAutonomousLLM: true,
    });
    assert.strictEqual(first.allowRetry, true);

    const second = await runChallengeResolutionCycle({
      conversationId,
      stageName: 'Architect',
      validationErrors: ['Architecture Parser Error: Module "Authentication Module" has no "- Owned Files:" entries.'],
      candidateContent: badArch,
      skipAutonomousLLM: true,
    });
    assert.strictEqual(second.duplicateBlocked, true);
    assert.strictEqual(second.allowRetry, false);
  });

  it('9. classifies a genuine contract contradiction as REQUIREMENT_VIOLATION', async () => {
    const upstream = {
      'plan.md': '### Technical Constraints\n- Authentication: Server authentication required (JWT)',
      'requirements.md': '### Functional Requirements\n1. Users must log in with JWT session.',
    };
    const contradictingArch = validBase.replace('**Authentication**: JWT', '**Authentication**: None');

    const res = await validateStageCandidate({
      conversationId: 'test-conv-contra',
      pipelineRunId: 'test-run-contra',
      candidate: {
        stage: 'Architect',
        executionId: 'exec-1',
        attempt: 1,
        content: contradictingArch,
        contentHash: 'h1',
        generatedAt: new Date(),
      },
      upstreamContext: upstream,
    });

    assert.strictEqual(res.accepted, false);
    const classified = classifyValidationFailures({
      stageName: 'Architect',
      errors: res.errors,
      candidateContent: contradictingArch,
      upstreamArtifacts: upstream,
    });
    assert.ok(classified.some((c) => c.category === 'REQUIREMENT_VIOLATION'));
  });

  it('10. classifies conflicting upstream requirements as REQUIREMENT_AMBIGUITY and halts for human clarification', async () => {
    const conversationId = await makeConvo('Upstream Ambiguity');
    const upstreamConflict = {
      'plan.md': '### Technical Constraints\n- Authentication: None',
      'requirements.md': '### Functional Requirements\n1. Users must log in with JWT authentication.',
    };

    const cycle = await runChallengeResolutionCycle({
      conversationId,
      stageName: 'Architect',
      validationErrors: ['Architect Specification Contradiction: Authentication contradiction across specification artifacts.'],
      candidateContent: validBase.replace('**Authentication**: JWT', '**Authentication**: None'),
      upstreamArtifacts: upstreamConflict,
      skipAutonomousLLM: true,
    });

    assert.strictEqual(cycle.classifications[0].category, 'REQUIREMENT_AMBIGUITY');
    assert.strictEqual(cycle.queenDetermination, 'AMBIGUOUS_NEED_HUMAN');
    assert.strictEqual(cycle.requiresHumanClarification, true);
    assert.strictEqual(cycle.allowRetry, false);
  });

  it('Section 10 Acceptance Test: resolves Auth contradiction first, investigates Authentication Module Owned Files cleanly, preserves Auth pass, and versions revisions', async () => {
    const conversationId = await makeConvo('Section 10 Auth + Owned Files E2E');
    const upstream = {
      'plan.md': '### Project Name\nSecure Portal\n### Technical Constraints\n- Authentication: Server authentication required (JWT)',
      'requirements.md': '### Features\n1. **Authentication**\n- Description: Users log in securely.',
    };

    // Attempt 1: Architecture fails Authentication contradiction
    const attempt1Arch = validBase
      .replace('**Authentication**: JWT', '**Authentication**: None')
      .replace('src/lib/auth.ts, src/app/api/auth/route.ts', 'src/lib/auth.ts, src/app/api/auth/route.ts');
    const v1 = await validateStageCandidate({
      conversationId,
      pipelineRunId: 'run-s10',
      candidate: { stage: 'Architect', executionId: 'e1', attempt: 1, content: attempt1Arch, contentHash: 'h1', generatedAt: new Date() },
      upstreamContext: upstream,
    });
    assert.strictEqual(v1.accepted, false);

    const rev1 = await recordArtifactRevision({
      conversationId,
      stageName: 'Architect',
      artifactName: 'architecture.md',
      content: attempt1Arch,
      errorsBefore: [],
      errorsAfter: v1.errors,
      classifications: classifyValidationFailures({
        stageName: 'Architect',
        errors: v1.errors,
        candidateContent: attempt1Arch,
        upstreamArtifacts: upstream,
      }),
      responsibleAgent: 'Architect',
    });
    assert.strictEqual(rev1.version, 1);

    // Attempt 2: Auth fixed, but Authentication Module declared without inline Owned Files (e.g., Owned Files: None)
    const attempt2Arch = validBase.replace(
      '- Owned Files: src/lib/auth.ts, src/app/api/auth/route.ts',
      '- Owned Files: None'
    );
    const v2 = await validateStageCandidate({
      conversationId,
      pipelineRunId: 'run-s10',
      candidate: { stage: 'Architect', executionId: 'e2', attempt: 2, content: attempt2Arch, contentHash: 'h2', generatedAt: new Date() },
      upstreamContext: upstream,
    });
    assert.strictEqual(v2.accepted, false);
    assert.ok(v2.errors.some((e) => e.includes('Authentication Module') && e.includes('Owned Files')));

    // Independent Section 4 investigation identifies legitimate candidate files from tree without hallucinating
    const investigation = investigateOwnedFilesError({
      moduleName: 'Authentication Module',
      architectureContent: attempt2Arch,
      upstreamArtifacts: upstream,
    });
    assert.strictEqual(investigation.requiredByUpstreamRequirements, true);
    assert.deepStrictEqual(investigation.legitimateCandidateFiles.sort(), [
      'src/app/api/auth/route.ts',
      'src/lib/auth.ts',
    ]);

    const cycle = await runChallengeResolutionCycle({
      conversationId,
      stageName: 'Architect',
      validationErrors: v2.errors,
      candidateContent: attempt2Arch,
      upstreamArtifacts: upstream,
      skipAutonomousLLM: true,
    });
    assert.strictEqual(cycle.allowRetry, true);

    // Attempt 3: Legitimate auth files assigned using valid bold multi-line format, preserving Authentication: JWT
    const attempt3Arch = validBase.replace(
      '- Owned Files: src/lib/auth.ts, src/app/api/auth/route.ts',
      '- **Owned Files**:\n  - src/lib/auth.ts\n  - src/app/api/auth/route.ts'
    );
    const v3 = await validateStageCandidate({
      conversationId,
      pipelineRunId: 'run-s10',
      candidate: { stage: 'Architect', executionId: 'e3', attempt: 3, content: attempt3Arch, contentHash: 'h3', generatedAt: new Date() },
      upstreamContext: upstream,
    });
    assert.strictEqual(v3.accepted, true, `Expected Attempt 3 to pass, got: ${v3.errors.join('; ')}`);

    // Revalidate dependency preservation (Tech Stack unchanged -> requirements_alignment preserved)
    const depCheck3 = evaluateValidationDependencies({
      errors: [],
      changedSections: ['Modules'],
      previousStatus: { requirements_alignment: 'PASSED' },
    });
    assert.strictEqual(depCheck3.nodes.requirements_alignment.status, 'PASSED'); // affected by Modules

    const reval = await recordCorrectionAndRevalidation({
      resolutionId: cycle.resolutionId,
      conversationId,
      stageName: 'Architect',
      revisedContent: attempt3Arch,
      previousContent: attempt2Arch,
      upstreamArtifacts: upstream,
      passed: true,
    });
    assert.strictEqual(reval.lifecycleState, 'RESUMPTION');
    assert.strictEqual(reval.cosmeticFixBlocked, false);

    const rev3 = await recordArtifactRevision({
      conversationId,
      stageName: 'Architect',
      artifactName: 'architecture.md',
      content: attempt3Arch,
      previousContent: attempt2Arch,
      errorsBefore: v2.errors,
      errorsAfter: [],
      resolutionId: cycle.resolutionId,
      decisionId: cycle.decisionId,
      responsibleAgent: 'Architect',
      verificationEvidence: 'All Architect contract checks passed with legitimate Owned Files; Authentication: JWT preserved.',
    });
    assert.strictEqual(rev3.version, 2);

    const history = await getArtifactRevisions(conversationId, 'architecture.md');
    assert.strictEqual(history.length, 2);
    assert.strictEqual(history[1].noOpChange, false);
    assert.ok(history[1].verificationEvidence?.includes('Authentication: JWT preserved'));
  });
});
