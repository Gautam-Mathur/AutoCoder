/**
 * @fileoverview Tests for deterministic document auto-repair, accumulated failure memory,
 * DB failure history hydration, and the self-healing throw loop (`contract-self-healer`).
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert';
import { prisma } from '../../../db';
import {
  ContractFailureMemory,
  attemptDeterministicDocumentRepair,
  executeWithSelfHealingThrowLoop,
  loadPriorStageFailures,
} from '../contract-self-healer';
import { validateArchitectureArtifact } from '../spec-contract';

// Suite covering deterministic architecture repair, failure memory, and stage retry loops
describe('Contract Self-Healer: Deterministic Repair, Failure Memory & Throw Loop', () => {
  const createdConvIds: string[] = [];

  afterEach(async () => {
    for (const cid of createdConvIds) {
      await prisma.stageExecution.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.pipelineRun.deleteMany({ where: { conversationId: cid } }).catch(() => {});
      await prisma.conversation.deleteMany({ where: { id: cid } }).catch(() => {});
    }
    createdConvIds.length = 0;
  });

  // Tests deterministic AST/markdown repair passes on malformed architecture artifacts
  describe('1. Deterministic Document Auto-Repair', () => {
    // Strips outer code fence and assigns unclaimed CSS file to Frontend Application
    it('claims unclaimed src/styles/globals.css into Frontend Application and passes validation', () => {
      const brokenArch = `Here is the architecture:
\`\`\`markdown
### Tech Stack
- **Frontend**: React
- **Frontend Entry Point**: src/app/page.tsx
- **Backend**: Next.js API Routes
- **Backend Entry Point**: src/app/api/route.ts
- **Database**: SQLite
- **ORM**: Prisma
- **Authentication**: None
- **Build Tool**: Next.js
- **Additional**: Tailwind CSS

### Project Folder Structure
project-root/
├── src/
│   ├── app/
│   │   ├── page.tsx
│   │   ├── layout.tsx
│   │   └── api/
│   │       └── route.ts
│   ├── lib/
│   │   └── prisma.ts
│   └── styles/
│       └── globals.css
├── package.json
└── prisma/
    └── schema.prisma

### Project Files
- src/app/page.tsx
- src/app/layout.tsx
- src/app/api/route.ts
- src/lib/prisma.ts
- src/styles/globals.css
- package.json
- prisma/schema.prisma

### Modules

**Frontend Application**
- Responsibility: Renders the main UI pages
- Owned Files: src/app/page.tsx, src/app/layout.tsx
- Depends On: API Module
- Supports Features: Dashboard

**API Module**
- Responsibility: Serves backend API endpoints
- Owned Files: src/app/api/route.ts
- Depends On: Data Access Module
- Supports Features: API

**Data Access Module**
- Responsibility: Manages Prisma database access
- Owned Files: src/lib/prisma.ts, prisma/schema.prisma
- Depends On: None
- Supports Features: Persistence

### Conventions
- **File Naming**: camelCase
- **Function Naming**: camelCase
- **Import Style**: ES6 import/export
- **Entry Point**: src/app/page.tsx
\`\`\``;

      // Strip outer fence/preamble first via repairer
      const initialCheck = validateArchitectureArtifact(brokenArch);
      assert.strictEqual(initialCheck.valid, false);

      const repair = attemptDeterministicDocumentRepair({
        stageName: 'Architect',
        candidateContent: brokenArch,
        errors: [
          ...initialCheck.errors,
          'Architecture Contract Error: File "src/styles/globals.css" from Project Folder Structure is not claimed by any module.',
        ],
      });

      assert.strictEqual(repair.repaired, true);
      const recheck = validateArchitectureArtifact(repair.content);
      assert.strictEqual(recheck.valid, true, `Expected repaired arch to pass, got: ${recheck.errors.join('; ')}`);
      assert.ok(repair.content.includes('src/styles/globals.css'));
    });

    // Removes duplicate module file claims and strips invalid self/file-path Depends On entries
    it('deduplicates duplicate file ownership and fixes self-dependency + file-path Depends On', () => {
      const brokenArch = `### Tech Stack
- **Frontend**: React
- **Frontend Entry Point**: src/app/page.tsx
- **Backend**: Next.js API Routes
- **Backend Entry Point**: src/app/api/route.ts
- **Database**: SQLite
- **ORM**: Prisma
- **Authentication**: None
- **Build Tool**: Next.js
- **Additional**: None

### Project Folder Structure
project-root/
├── src/
│   ├── app/
│   │   ├── page.tsx
│   │   └── api/
│   │       └── route.ts
│   └── lib/
│       └── prisma.ts
└── package.json

### Project Files
- src/app/page.tsx
- src/app/api/route.ts
- src/lib/prisma.ts
- package.json

### Modules

**Frontend Application**
- Responsibility: Renders UI
- Owned Files: src/app/page.tsx, src/lib/prisma.ts
- Depends On: Frontend Application, src/lib/prisma.ts
- Supports Features: UI

**Data Access Module**
- Responsibility: Manages DB
- Owned Files: src/lib/prisma.ts
- Depends On: None
- Supports Features: DB

**API Module**
- Responsibility: Handles API
- Owned Files: src/app/api/route.ts
- Depends On: Data Access Module
- Supports Features: API

### Conventions
- **File Naming**: camelCase
- **Function Naming**: camelCase
- **Import Style**: ES6
- **Entry Point**: src/app/page.tsx`;

      const initialCheck = validateArchitectureArtifact(brokenArch);
      assert.strictEqual(initialCheck.valid, false);

      const repair = attemptDeterministicDocumentRepair({
        stageName: 'Architect',
        candidateContent: brokenArch,
        errors: initialCheck.errors,
      });

      assert.strictEqual(repair.repaired, true);
      const recheck = validateArchitectureArtifact(repair.content);
      assert.strictEqual(recheck.valid, true, `Expected repaired arch to pass, got: ${recheck.errors.join('; ')}`);
    });

    // Syncs Project Files tree inventory without misassigning backend files to Frontend Application
    it('syncs Project Files inventory while refusing to poison Frontend Application with unclaimed backend files', () => {
      const brokenArch = `### Tech Stack
- **Frontend**: Plain HTML/CSS/JS
- **Frontend Entry Point**: index.html
- **Backend**: Node.js/Express
- **Backend Entry Point**: server.js
- **Database**: MongoDB
- **ORM**: Mongoose
- **Authentication**: Passport.js
- **Build Tool**: None
- **Additional**: Reseller Module

### Project Folder Structure
project-root/
├── index.html
├── style.css
├── script.js
├── README.md
├── server.js
├── routes/
│   └── auth.js
└── models/
    └── User.js

### Project Files
- index.html
- style.css
- script.js
- README.md

### Modules

**Frontend Application**
- Responsibility: Handles frontend UI interactions.
- Owned Files: index.html, style.css, script.js
- Depends On: None
- Supports Features: User UI

### Conventions
- **File Naming**: camelCase
- **Function Naming**: camelCase
- **Import Style**: ES6
- **Entry Point**: index.html loads script.js`;

      const initialCheck = validateArchitectureArtifact(brokenArch);
      assert.strictEqual(initialCheck.valid, false);
      assert.ok(initialCheck.errors.some((e) => e.includes('Project Files inventory is missing tree file "server.js"')));

      const repair = attemptDeterministicDocumentRepair({
        stageName: 'Architect',
        candidateContent: brokenArch,
        errors: initialCheck.errors,
      });

      assert.strictEqual(repair.repaired, true);
      assert.ok(repair.content.includes('- server.js'));
      assert.ok(repair.content.includes('- routes/auth.js'));
      assert.ok(repair.content.includes('- models/User.js'));

      // Must NOT poison Frontend Application Owned Files with backend paths when no backend module matches cleanly
      const frontendOwnedLine = repair.content.match(/- Owned Files:[^\n]*/)?.[0] || '';
      assert.strictEqual(frontendOwnedLine.includes('server.js'), false);
      assert.strictEqual(frontendOwnedLine.includes('routes/auth.js'), false);
      assert.strictEqual(frontendOwnedLine.includes('models/User.js'), false);

      const recheck = validateArchitectureArtifact(repair.content);
      assert.strictEqual(recheck.valid, false);
      assert.ok(recheck.errors.some((e) => e.includes('not claimed by any module')));
    });

    // Assigns unclaimed backend routes/models to an existing Backend Application module
    it('cleanly assigns unclaimed backend files when a matching Backend Application module exists', () => {
      const brokenArch = `### Tech Stack
- **Frontend**: Plain HTML/CSS/JS
- **Frontend Entry Point**: index.html
- **Backend**: Node.js/Express
- **Backend Entry Point**: server.js
- **Database**: MongoDB
- **ORM**: Mongoose
- **Authentication**: Passport.js
- **Build Tool**: None

### Project Folder Structure
project-root/
├── index.html
├── style.css
├── script.js
├── README.md
├── server.js
├── routes/
│   └── auth.js
└── models/
    └── User.js

### Project Files
- index.html
- style.css
- script.js
- README.md

### Modules

**Frontend Application**
- Responsibility: Handles frontend UI interactions.
- Owned Files: index.html, style.css, script.js
- Depends On: None
- Supports Features: User UI

**Backend Application**
- Responsibility: Serves API routes and persistence models.
- Owned Files: server.js
- Depends On: None
- Supports Features: API & Auth

### Conventions
- **File Naming**: camelCase
- **Function Naming**: camelCase
- **Import Style**: ES6
- **Entry Point**: index.html loads script.js`;

      const initialCheck = validateArchitectureArtifact(brokenArch);
      assert.strictEqual(initialCheck.valid, false);

      const repair = attemptDeterministicDocumentRepair({
        stageName: 'Architect',
        candidateContent: brokenArch,
        errors: initialCheck.errors,
      });

      assert.strictEqual(repair.repaired, true);
      const recheck = validateArchitectureArtifact(repair.content);
      assert.strictEqual(recheck.valid, true, `Expected synced arch with Backend Application to pass, got: ${recheck.errors.join('; ')}`);
      assert.ok(repair.content.includes('routes/auth.js'));
      assert.ok(repair.content.includes('models/User.js'));
    });

    // Removes unsupported module fields and deduplicates repeated Tech Stack/Conventions keys
    it('strips unsupported module bullet fields like Additional Routes and deduplicates Tech Stack/Conventions keys', () => {
      const brokenArch = `### Tech Stack
- **Frontend**: React
- **Frontend Entry Point**: index.html
- **Backend**: Express
- **Backend Entry Point**: server.js
- **Database**: PostgreSQL
- **ORM**: Prisma
- **Database**: PostgreSQL
- **Authentication**: JWT
- **Build Tool**: Webpack
- **Additional**: None

### Project Folder Structure
project-root/
├── index.html
└── server.js

### Project Files
- index.html
- server.js

### Modules

**Frontend Application**
- Responsibility: Renders UI
- Owned Files: index.html
- Depends On: None
- Supports Features: UI

**Backend Application**
- Responsibility: Serves backend routes
- Owned Files: server.js
- Depends On: None
- Supports Features: API
- Additional Routes: /api/roles, /api/permissions

### Conventions
- **File Naming**: camelCase
- **Function Naming**: camelCase
- **Import Style**: ES6
- **Entry Point**: index.html loads server.js
- **File Naming**: camelCase`;

      // Benign extra module keys like "Additional Routes" warn cleanly without crashing parseArchitecture,
      // while attemptDeterministicDocumentRepair still normalizes/strips them and deduplicates Tech Stack keys.
      const initialCheck = validateArchitectureArtifact(brokenArch);
      assert.strictEqual(initialCheck.valid, true);

      const repair = attemptDeterministicDocumentRepair({
        stageName: 'Architect',
        candidateContent: brokenArch,
        errors: ['Unknown module field "Additional Routes"'],
      });

      assert.strictEqual(repair.repaired, true);
      const recheck = validateArchitectureArtifact(repair.content);
      assert.strictEqual(recheck.valid, true, `Expected clean arch after stripping Additional Routes, got: ${recheck.errors.join('; ')}`);
      assert.ok(!repair.content.includes('Additional Routes'));
      assert.strictEqual(repair.content.match(/-\s*\*\*Database\*\*:\s*PostgreSQL/g)?.length, 1);
    });

    // Guards audit-stage reports (Security, Reviewer) against deterministic mutation
    it('never mutates Security or Reviewer reports', () => {
      const res = attemptDeterministicDocumentRepair({
        stageName: 'Security',
        candidateContent: '### Security Status\nSECURE',
        errors: ['Missing Workspace Hash'],
      });
      assert.strictEqual(res.repaired, false);
    });
  });

  // Tests in-memory ContractFailureMemory accumulation and Prisma failure loading on resume
  describe('2. Accumulated Failure Memory & Resumed DB History', () => {
    // Accumulates prior attempt errors and embeds latest draft in surgical retry feedback
    it('remembers all prior attempt errors and includes previous draft for surgical fix', () => {
      const mem = new ContractFailureMemory();
      mem.recordFailure(1, 'CANDIDATE', ['Error A: Missing src/styles/globals.css'], 'draft v1');
      mem.recordFailure(2, 'CANDIDATE', ['Error B: Duplicate src/lib/prisma.ts'], 'draft v2');

      const feedback = mem.buildRetryFeedback('Architect', ['Error B: Duplicate src/lib/prisma.ts']);
      assert.ok(feedback.includes('Error B: Duplicate src/lib/prisma.ts'));
      assert.ok(feedback.includes('ACCUMULATED FAILURE MEMORY'));
      assert.ok(feedback.includes('Error A: Missing src/styles/globals.css'));
      assert.ok(feedback.includes('draft v2'));
    });

    // Loads failed StageExecution validationErrors from Prisma for resumed pipeline runs
    it('loads prior failed StageExecution validationErrors from DB on resume', async () => {
      const cid = `self-heal-db-${Date.now()}`;
      createdConvIds.push(cid);

      await prisma.conversation.create({
        data: { id: cid, title: 'Self Heal Test', originalPrompt: 'test', status: 'Running', currentStage: 'Architect' },
      });
      const run = await prisma.pipelineRun.create({
        data: { conversationId: cid, state: 'RUNNING', currentStage: 'Architect', attempt: 1 },
      });
      await prisma.stageExecution.create({
        data: {
          conversationId: cid,
          pipelineRunId: run.id,
          stageName: 'Architect',
          attempt: 1,
          state: 'FAILED',
          validationErrors: 'Architecture Contract Error: File "src/styles/globals.css" from Project Folder Structure is not claimed by any module.',
        },
      });

      const prior = await loadPriorStageFailures(run.id, 'Architect');
      assert.strictEqual(prior.length, 1);
      assert.ok(prior[0].includes('src/styles/globals.css'));
    });
  });

  // Tests throw-loop retry directives, upstream Architect revision, and fail-closed stagnation halt
  describe('3. Self-Healing Throw Loop', () => {
    // Retries stage with failure memory directive after a stage validation exception
    it('catches Stage validation throw, remembers failure, and retries to success', async () => {
      let calls = 0;
      const directives: Array<string | undefined> = [];
      const events: any[] = [];

      const result = await executeWithSelfHealingThrowLoop({
        stageName: 'Architect',
        maxThrowHealRounds: 2,
        onEvent: (e) => events.push(e),
        executeStage: async (_stage, directive) => {
          calls++;
          directives.push(directive);
          if (calls === 1) {
            throw new Error(
              'Stage validation failed for Architect: Architecture Contract Error: File "src/styles/globals.css" from Project Folder Structure is not claimed by any module.'
            );
          }
          return { content: 'healed-architecture' };
        },
      });

      assert.strictEqual(calls, 2);
      assert.deepStrictEqual(result, { content: 'healed-architecture' });
      assert.strictEqual(directives[0], undefined);
      assert.ok(directives[1]?.includes('src/styles/globals.css'));
      assert.ok(events.some((e) => e.message?.includes('Self-Heal Throw Loop')));
    });

    // Escalates ARCHITECTURE_REVISION_REQUIRED to Architect and then re-runs Blueprinter
    it('re-runs Architect when Blueprinter throws ARCHITECTURE_REVISION_REQUIRED', async () => {
      const executedStages: string[] = [];
      let revisedCount = 0;
      let bpAttempts = 0;

      const result = await executeWithSelfHealingThrowLoop({
        stageName: 'Blueprinter',
        maxThrowHealRounds: 2,
        onEvent: () => {},
        onStageRevised: async () => {
          revisedCount++;
        },
        executeStage: async (stage, directive) => {
          executedStages.push(stage);
          if (stage === 'Blueprinter') {
            bpAttempts++;
            if (bpAttempts === 1) {
              throw new Error(
                'Stage validation failed for Blueprinter: ARCHITECTURE_REVISION_REQUIRED: src/styles/globals.css missing from architecture.md'
              );
            }
            assert.ok(directive?.includes('ARCHITECTURE_REVISION_REQUIRED'));
            return { content: 'healed-blueprint' };
          }
          assert.strictEqual(stage, 'Architect');
          assert.ok(directive?.includes('SELF-HEALING ARCHITECTURE REVISION REQUIRED'));
          return { content: 'revised-architecture' };
        },
      });

      assert.deepStrictEqual(executedStages, ['Blueprinter', 'Architect', 'Blueprinter']);
      assert.strictEqual(revisedCount, 1);
      assert.deepStrictEqual(result, { content: 'healed-blueprint' });
    });

    // Halts fail-closed when the exact same validation error repeats across attempts
    it('halts fail-closed if identical contract failure repeats', async () => {
      let calls = 0;
      await assert.rejects(
        () =>
          executeWithSelfHealingThrowLoop({
            stageName: 'Architect',
            maxThrowHealRounds: 2,
            onEvent: () => {},
            executeStage: async () => {
              calls++;
              throw new Error('Stage validation failed for Architect: Identical persistent error');
            },
          }),
        /Identical persistent error/
      );
      assert.strictEqual(calls, 2);
    });
  });
});
