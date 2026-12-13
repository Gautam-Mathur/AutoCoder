import { after, describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { prisma } from '../../../db';
import { writeVirtualFile } from '../vfs';
import { buildLogicFlowFromSnapshot, buildLogicFlowGraph } from '../logic-flow-builder';
import { mergeLiveStreamIntoLogicFlow } from '../logic-flow-types';
import { deleteConversationMemoryDir, writeMemoryRecord } from '../memory-storage';

describe('Live Logic Flowchart Builder & Stream Overlay', () => {
  const createdConvIds: string[] = [];

  after(async () => {
    for (const id of createdConvIds) {
      await prisma.conversation.delete({ where: { id } }).catch(() => {});
      deleteConversationMemoryDir(id);
      const projDir = path.join(process.cwd(), 'projects', id);
      if (fs.existsSync(projDir)) {
        fs.rmSync(projDir, { recursive: true, force: true });
      }
    }
  });

  it('builds a connected feature -> UI -> API -> logic -> DB flow graph from specs and TypeScript source AST', () => {
    const specs: Record<string, string> = {
      'requirements.md': [
        '### Features',
        '- **User Authentication**: Sign up and log in with email and password.',
        '- **Protected Dashboard**: Display authenticated workspace tasks.',
      ].join('\n'),
      'architecture.md': [
        '### Tech Stack',
        '- Framework: Next.js App Router',
        '',
        '### Project Folder Structure',
        'project-root/',
        '├── src/app/login/page.tsx',
        '├── src/app/dashboard/page.tsx',
        '├── src/app/api/auth/login/route.ts',
        '└── src/lib/auth.ts',
        '',
        '### Project Files',
        '- src/app/login/page.tsx',
        '- src/app/dashboard/page.tsx',
        '- src/app/api/auth/login/route.ts',
        '- src/lib/auth.ts',
        '',
        '### Modules',
        '**Auth Module**',
        '- Responsibility: Verify user credentials and issue JWT session cookies.',
        '- Owned Files: src/lib/auth.ts, src/app/api/auth/login/route.ts, src/app/login/page.tsx',
        '- Depends On: Dashboard Module',
        '- Supports Features: User Authentication',
        '',
        '**Dashboard Module**',
        '- Responsibility: Render authenticated dashboard workspace.',
        '- Owned Files: src/app/dashboard/page.tsx',
        '- Depends On: None',
        '- Supports Features: Protected Dashboard',
        '',
        '### Conventions',
        '- Validate credentials strictly.',
      ].join('\n'),
      'backend_spec.md': [
        '### API Endpoints',
        '- POST /api/auth/login',
        '  - Auth Required: No',
        '',
        '### Database Schema',
        'model User {',
        '  id String @id',
        '  email String @unique',
        '  sessions Session[]',
        '}',
        'model Session {',
        '  id String @id',
        '  userId String',
        '  user User @relation(fields: [userId], references: [id])',
        '}',
      ].join('\n'),
      'ui_spec.md': [
        '### Page: Login Screen',
        '- Route: /login',
        '- File: src/app/login/page.tsx',
        'Handles user credentials form submission to POST /api/auth/login and navigates to /dashboard.',
      ].join('\n'),
      'blueprint.md': [
        '### File: src/lib/auth.ts',
        '- **Owner Module**: Auth Module',
        '- **Purpose**: Hash passwords and sign JWT session tokens',
        '- **Dependencies**: None',
        '- **Exports**: verifyPassword, signJwt',
      ].join('\n'),
    };

    const sourceFiles = new Map<string, string>([
      [
        'src/lib/auth.ts',
        'import crypto from "bcryptjs";\n' +
          'export function verifyPassword(raw: string, hash: string): boolean { return Boolean(crypto) && raw.length > 0 && hash.length > 0; }\n' +
          'export function signJwt(userId: string): string { return "jwt:" + userId; }\n',
      ],
      [
        'src/app/api/auth/login/route.ts',
        'import { verifyPassword, signJwt } from "@/lib/auth";\n' +
          'export async function POST(req: Request) {\n' +
          '  const user = await prisma.user.findUnique({ where: { email: "a@b.com" } });\n' +
          '  if (!user || !verifyPassword("x", "y")) return new Response("401", { status: 401 });\n' +
          '  return Response.json({ token: signJwt(user.id) });\n' +
          '}\n',
      ],
      [
        'src/app/login/page.tsx',
        'export default function LoginPage() {\n' +
          '  async function onSubmit() {\n' +
          '    await fetch("/api/auth/login", { method: "POST" });\n' +
          '    router.push("/dashboard");\n' +
          '  }\n' +
          '  return null;\n' +
          '}\n',
      ],
      [
        'src/app/dashboard/page.tsx',
        'export default function DashboardPage() { return null; }\n',
      ],
    ]);

    const graph = buildLogicFlowFromSnapshot({
      conversationId: 'test-conv-flow',
      projectTitle: 'Auth Flow Demo',
      currentStage: 'Coder',
      pipelineStatus: 'Active',
      specs,
      sourceFiles,
      decisions: [
        {
          title: 'Use HttpOnly JWT Cookie',
          decision: 'Store signed JWT inside HttpOnly SameSite=Lax cookie.',
          status: 'COMMITTED',
          associatedFiles: ['src/lib/auth.ts'],
        },
      ],
      findings: [
        {
          stageName: 'Security',
          title: 'Enforce rate limit on login route',
          content: 'Missing brute-force rate limit warning on POST /api/auth/login',
          sourceId: 'src/app/api/auth/login/route.ts',
        },
      ],
    });

    const authFeature = graph.nodes.find((n) => n.kind === 'feature' && n.label.includes('User Authentication'));
    const authModule = graph.nodes.find((n) => n.kind === 'module' && n.label === 'Auth Module');
    const loginUi = graph.nodes.find((n) => n.kind === 'ui' && n.files.includes('src/app/login/page.tsx'));
    const dashboardUi = graph.nodes.find((n) => n.kind === 'ui' && n.files.includes('src/app/dashboard/page.tsx'));
    const loginApi = graph.nodes.find((n) => n.kind === 'api' && n.files.includes('src/app/api/auth/login/route.ts'));
    const authLib = graph.nodes.find((n) => n.kind === 'logic' && n.files.includes('src/lib/auth.ts'));
    const userEntity = graph.nodes.find((n) => n.kind === 'entity' && n.label.includes('User'));

    assert.ok(authFeature, 'Auth feature node exists');
    assert.ok(authModule, 'Auth Architect module node exists');
    assert.ok(loginUi, 'Login UI node exists');
    assert.ok(dashboardUi, 'Dashboard UI node exists');
    assert.ok(loginApi, 'Login API node exists');
    assert.ok(authLib, 'Auth lib logic node exists');
    assert.ok(userEntity, 'User entity node exists');

    // Verify 6-lane progression
    assert.strictEqual(authFeature.lane, 0);
    assert.strictEqual(authModule.lane, 1);
    assert.strictEqual(loginUi.lane, 2);
    assert.strictEqual(loginApi.lane, 3);
    assert.strictEqual(authLib.lane, 4);
    assert.strictEqual(userEntity.lane, 5);

    assert.ok(authLib.symbols.includes('verifyPassword'));
    assert.ok(authLib.exportDetails?.some((e) => e.name === 'signJwt' && e.signature?.includes('signJwt')));
    assert.ok(authLib.packages?.includes('bcryptjs'));
    assert.ok(authLib.decisions?.some((d) => d.includes('Use HttpOnly JWT Cookie')));
    assert.ok(loginApi.findings?.some((f) => f.includes('rate limit')));
    assert.ok(loginApi.imports?.some((imp) => imp.path === 'src/lib/auth.ts' && imp.names.includes('verifyPassword')));

    // Verify full chain: Feature -> Architect Module -> UI & Backend API -> Coder Files (with named imports) -> DB
    assert.ok(
      graph.edges.some((e) => e.source === authFeature.id && e.target === authModule.id && e.kind === 'implements'),
      'Feature links to Architect module'
    );
    assert.ok(
      graph.edges.some((e) => e.source === authModule.id && e.target === loginApi.id && e.kind === 'implements'),
      'Architect module links to Backend API'
    );
    assert.ok(
      graph.edges.some((e) => e.source === authFeature.id && e.target === loginApi.id && e.kind === 'implements'),
      'Feature links directly to Backend API'
    );
    assert.ok(
      graph.edges.some((e) => e.source === loginUi.id && e.target === loginApi.id && e.kind === 'calls_api'),
      'Login UI calls /api/auth/login'
    );
    assert.ok(
      graph.edges.some((e) => e.source === loginUi.id && e.target === dashboardUi.id && e.kind === 'navigates'),
      'Login UI navigates to Dashboard UI'
    );
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === loginApi.id &&
          e.target === authLib.id &&
          e.kind === 'imports' &&
          e.label.includes('verifyPassword')
      ),
      'Login API imports src/lib/auth.ts with named symbols on edge label'
    );
    assert.ok(
      graph.edges.some((e) => e.source === loginApi.id && e.target === userEntity.id && e.kind === 'data_access'),
      'Login API queries Prisma User model'
    );

    // Verify live streaming overlay promotes active node + adds live unseen node
    const liveMerged = mergeLiveStreamIntoLogicFlow(graph, {
      currentStage: 'Coder',
      pipelineStatus: 'Active',
      coderCurrentFile: 'src/lib/auth.ts',
      completedFiles: ['src/app/dashboard/page.tsx'],
      streamProgress: {
        agent: 'Coder',
        targetFile: 'src/app/register/page.tsx',
        tokenCount: 185,
        latestText: 'fetch("/api/auth/login", { method: "POST" });',
      },
    });

    assert.ok(liveMerged);
    const liveRegisterNode = liveMerged.nodes.find((n) => n.files.includes('src/app/register/page.tsx'));
    assert.ok(liveRegisterNode, 'Live streaming overlay adds active unseen file node');
    assert.strictEqual(liveRegisterNode.status, 'implementing');
    assert.strictEqual(liveRegisterNode.streamingTokens, 185);
    assert.ok(
      liveMerged.edges.some(
        (e) => e.source === liveRegisterNode.id && e.target === loginApi.id && e.kind === 'calls_api' && e.live
      ),
      'Live overlay infers calls_api edge from streaming code buffer'
    );
  });

  it('loads real conversation specs, VFS files, and SSD findings via buildLogicFlowGraph', async () => {
    const convId = `test-flow-${Date.now()}`;
    createdConvIds.push(convId);

    await prisma.conversation.create({
      data: {
        id: convId,
        title: 'Live Flow Integration Test',
        status: 'Running',
        currentStage: 'Coder',
        originalPrompt: 'Build a Kanban app with login and tasks board.',
      },
    });

    const run = await prisma.pipelineRun.create({
      data: {
        conversationId: convId,
        state: 'RUNNING',
        currentStage: 'Coder',
      },
    });

    const coderStage = await prisma.stageExecution.create({
      data: {
        conversationId: convId,
        pipelineRunId: run.id,
        stageName: 'Coder',
        attempt: 1,
        state: 'RUNNING',
      },
    });

    const archContent = [
      '### Tech Stack',
      '- Next.js',
      '### Project Folder Structure',
      'project-root/',
      '└── src/lib/board.ts',
      '### Project Files',
      '- src/lib/board.ts',
      '### Modules',
      '**Board Module**',
      '- Responsibility: Manage columns and cards.',
      '- Owned Files: src/lib/board.ts',
      '- Depends On: None',
      '### Conventions',
      '- Strict typing',
    ].join('\n');

    await prisma.artifactVersion.create({
      data: {
        conversationId: convId,
        pipelineRunId: run.id,
        stageName: 'Architect',
        filePath: 'architecture.md',
        version: 1,
        contentHash: 'hash-arch-1',
        content: archContent,
        state: 'ACCEPTED',
      },
    });

    await prisma.artifactVersion.create({
      data: {
        conversationId: convId,
        pipelineRunId: run.id,
        stageName: 'Blueprinter',
        filePath: 'blueprint.md',
        version: 1,
        contentHash: 'hash-bp-1',
        content: [
          '### File: src/lib/board.ts',
          '- **Owner Module**: Board Module',
          '- **Purpose**: Manage columns and cards.',
          '- **Dependencies**: None',
          '- **Exports**: moveCard',
        ].join('\n'),
        state: 'ACCEPTED',
      },
    });

    await writeVirtualFile(
      convId,
      'src/lib/board.ts',
      'export function moveCard(cardId: string) { return cardId; }\n',
      {
        pipelineRunId: run.id,
        stageExecutionId: coderStage.id,
        stageName: 'Coder',
      }
    );

    writeMemoryRecord({
      conversationId: convId,
      namespace: 'finding',
      key: 'board-perf',
      title: 'Batch reorder index writes',
      content: 'Use single transaction for reordering cards.',
      sourceKind: 'AGENT_NOTE',
      sourceId: 'src/lib/board.ts',
      stageName: 'Reviewer',
      authorityLevel: 'DERIVED_NOTE',
      actor: 'Reviewer',
    });

    const graph = await buildLogicFlowGraph(convId);
    assert.ok(graph);
    assert.strictEqual(graph.projectTitle, 'Live Flow Integration Test');
    const boardModule = graph.nodes.find((n) => n.kind === 'module' && n.label === 'Board Module');
    const boardNode = graph.nodes.find((n) => n.kind === 'logic' && n.files.includes('src/lib/board.ts'));
    assert.ok(boardModule);
    assert.ok(boardNode);
    assert.ok(boardNode.symbols.includes('moveCard'));
    assert.ok(
      graph.edges.some((e) => e.source === boardModule.id && e.target === boardNode.id && e.kind === 'implements')
    );
    assert.ok(boardNode.findings?.some((f) => f.includes('Batch reorder index writes')));
  });
});
