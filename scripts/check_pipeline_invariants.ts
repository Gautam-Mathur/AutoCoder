/**
 * @file scripts/check_pipeline_invariants.ts
 * @description Static code scanner and contract graph verifier for the Ruflo
 * multi-agent pipeline. Checks `src/lib/agents/ruflo` for forbidden status-check
 * anti-patterns and validates canonical stage DAG edges, artifact filenames,
 * input/output producer dependencies, and contract version registrations.
 */

import fs from 'fs';
import path from 'path';
import { STAGE_CONTRACTS } from '../src/lib/agents/ruflo/contracts/registry';
import { CONTRACT_VERSIONS } from '../src/lib/agents/ruflo/contracts/versions';
import { validateStageGraph, CANONICAL_STAGE_GRAPH, getCanonicalStageOrder } from '../src/lib/agents/ruflo/contracts/stage-graph';

/**
 * Static regex rules identifying pipeline anti-patterns (such as bypassing
 * `StageExecution` state in favor of legacy `status: 'Completed'` checks).
 */
const FORBIDDEN_PATTERNS = [
  {
    name: 'Raw status check bypassing StageExecution',
    pattern: /status:\s*['"]Completed['"]/,
    description: 'Use StageExecution state instead of Conversation/ExecutionHistory status for completed checks.',
  },
  {
    name: 'Residual Meeting Room UI route',
    pattern: /\/meeting-room\b/,
    description: 'Meeting Room UI routes have been removed; remove this residual reference.',
  },
  {
    name: 'Residual Meeting Room API endpoint',
    pattern: /\/api\/meeting-room\b/,
    description: 'Meeting Room API endpoints have been removed; remove this residual reference.',
  },
  {
    name: 'Residual meeting_room_ tool reference',
    pattern: /\bmeeting_room_[a-z0-9_]+\b/i,
    description: 'Meeting Room tools have been removed; remove this residual reference.',
  },
  {
    name: 'Residual Meeting Room env var',
    pattern: /\b(?:AUTOCODER_MEETING_ROOM|OLLAMA_COLLAB_MODEL)\b/,
    description: 'Obsolete Meeting Room environment variable reference.',
  },
  {
    name: 'Residual meeting-room module import',
    pattern: /agents\/ruflo\/meeting-room\//,
    description: 'The meeting-room module directory has been removed.',
  },
  {
    name: 'Residual removed Meeting Room Prisma model',
    pattern: /\b(?:MeetingRoom|MeetingParticipant|MeetingThread|MeetingMessage|MeetingDecisionRecord|WorkspaceFileLock)\b/,
    description: 'Removed Meeting Room Prisma model reference.',
  },
];

/**
 * Recursively scans TypeScript source files under `dir` for matches against
 * `FORBIDDEN_PATTERNS`, skipping build/test directories and comment lines.
 *
 * @param dir - Root directory to traverse.
 * @param results - Accumulator array populated with invariant warning matches.
 */
function scanDirectory(dir: string, results: Array<{ file: string; line: number; match: string; description: string }>) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Skip dependency, build output, and test directories during production code scan.
      if (entry.name !== 'node_modules' && entry.name !== '.next' && entry.name !== '__tests__') {
        scanDirectory(fullPath, results);
      }
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      const content = fs.readFileSync(fullPath, 'utf8');
      const lines = content.split('\n');

      lines.forEach((lineText, index) => {
        // Ignore this scanner script itself and comment-only lines to avoid false positives.
        if (fullPath.includes('check_pipeline_invariants.ts')) return;
        if (lineText.trim().startsWith('//') || lineText.trim().startsWith('*')) return;

        for (const rule of FORBIDDEN_PATTERNS) {
          if (rule.pattern.test(lineText)) {
            results.push({
              file: fullPath,
              line: index + 1,
              match: lineText.trim(),
              description: rule.description,
            });
          }
        }
      });
    }
  }
}

/**
 * Runs both the static code scan and structural contract/DAG invariant checks,
 * exiting with code 1 if any hard graph, filename, dependency, or version invariant fails.
 */
async function main() {
  console.log('🔍 Running Pipeline Invariant Static Code Scanner...\n');
  const results: Array<{ file: string; line: number; match: string; description: string }> = [];

  const targetDir = path.join(process.cwd(), 'src', 'lib', 'agents', 'ruflo');
  scanDirectory(targetDir, results);

  console.log(`Scan completed across ${targetDir}.`);

  // 1. Verify Canonical Stage Graph
  console.log('\n🔍 Verifying Canonical Stage Graph & DAG Invariants...');
  const graphErrors = validateStageGraph();
  if (graphErrors.length > 0) {
    console.error('❌ Invariant Error: Canonical Stage Graph validation failed:');
    graphErrors.forEach((e) => console.error(`  - ${e}`));
    process.exit(1);
  }


  // 2. Verify Filename Invariants
  console.log('\n🔍 Verifying Stage Contract Graph & Filename Invariants...');
  // Canonical stage-to-output-artifact mapping enforced across all pipeline stages.
  const canonicalFilenames: Record<string, string> = {
    Queen: 'plan.md',
    Planner: 'requirements.md',
    Architect: 'architecture.md',
    System: 'backend_spec.md',
    Designer: 'ui_spec.md',
    Blueprinter: 'blueprint.md',
    Coder: 'workspace.manifest.json',
    Tester: 'test_report.md',
    Debugger: 'debug_report.md',
    Security: 'security_report.md',
    Reviewer: 'review_report.md',
  };

  // Build reverse index from output filename -> producing stage name.
  const producers = new Map<string, string>();
  for (const [stage, contract] of Object.entries(STAGE_CONTRACTS)) {
    const expectedFile = canonicalFilenames[stage];
    if (contract.outputArtifact.name !== expectedFile) {
      console.error(`❌ Invariant Error: Stage ${stage} output artifact name '${contract.outputArtifact.name}' != canonical '${expectedFile}'`);
      process.exit(1);
    }
    producers.set(contract.outputArtifact.name, stage);
  }

  // 3. Verify graph dependencies match registry inputs
  for (const [stage, contract] of Object.entries(STAGE_CONTRACTS)) {
    const graphDependencies = CANONICAL_STAGE_GRAPH[stage as keyof typeof CANONICAL_STAGE_GRAPH] || [];
    const registryInputs = contract.inputArtifacts.map((i) => producers.get(i.name)).filter(Boolean);

    const graphSet = new Set(graphDependencies);
    for (const dep of registryInputs) {
      if (!graphSet.has(dep as any)) {
        console.error(`❌ Invariant Error: Stage ${stage} requires input artifact produced by '${dep}', but '${dep}' is missing from CANONICAL_STAGE_GRAPH.`);
        process.exit(1);
      }
    }
  }

  // 4. Verify CONTRACT_VERSIONS definitions
  for (const stage of getCanonicalStageOrder()) {
    const ver = CONTRACT_VERSIONS[stage as keyof typeof CONTRACT_VERSIONS];
    if (!ver) {
      console.error(`❌ Invariant Error: Stage ${stage} missing from CONTRACT_VERSIONS.`);
      process.exit(1);
    }
  }

  console.log('✅ Stage Contract Graph & Invariants verified successfully!');

  // Report static pattern warnings (non-fatal informational diagnostics).
  if (results.length === 0) {
    console.log('✅ No static code invariant violations found!');
  } else {
    console.log(`\n⚠️ Found ${results.length} potential invariant warning(s):\n`);
    for (const res of results) {
      console.log(`- ${path.relative(process.cwd(), res.file)}:${res.line}`);
      console.log(`  Match: "${res.match}"`);
      console.log(`  Rule:  ${res.description}\n`);
    }
  }
}

// Execute invariant checks and propagate unexpected errors to exit code 1.
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
