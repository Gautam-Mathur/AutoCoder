# AutoCoder

Multi-agent software engineering platform built on Next.js, React, Prisma (SQLite), and local/cloud LLM routing (Ollama by default, with OpenAI and Anthropic support).

AutoCoder runs an 11-stage contract-enforced pipeline that takes a natural-language prompt through planning, architecture, API/DB design, UI specification, file blueprinting, source code implementation, automated verification, debugging, security auditing, and final review—while streaming live progress into an interactive workspace and code flowchart.

---

## Core Architecture & Pipeline

### 11-Stage Contract Pipeline
Stages execute in canonical order defined in [`src/lib/agents/ruflo/contracts/`](./src/lib/agents/ruflo/contracts/):

| Stage | Artifact / Output | Execution Tier (Ollama) |
|---|---|---|
| `Queen` | `plan.md` | `7B` (`qwen2.5:7b`) |
| `Planner` | `requirements.md` | `7B` (`qwen2.5:7b`) |
| `Architect` | `architecture.md` | `14B` (`qwen2.5-coder:14b`) |
| `System` | `backend_spec.md` | `14B` (`qwen2.5-coder:14b`) |
| `Designer` | `ui_spec.md` | `14B` (`qwen2.5-coder:14b`) |
| `Blueprinter` | `blueprint.md` | `14B` (`qwen2.5-coder:14b`) |
| `Coder` | Project source files (VFS + disk) | `30B` (`qwen3-coder:30b`) |
| `Tester` | `test_report.md` | Deterministic verification |
| `Debugger` | `debug_report.md` + targeted fixes | `14B` (`qwen2.5-coder:14b`) |
| `Security` | `security_report.md` | `7B` (`qwen2.5:7b`) |
| `Reviewer` | `review_report.md` | `7B` (`qwen2.5:7b`) |

### Key Capabilities
- **Memory-Aware Tier Routing & Model Residency** ([`inference.ts`](./src/lib/agents/inference.ts), [`model-router.ts`](./src/lib/agents/ruflo/runtime/model-router.ts), [`model-runtime.ts`](./src/lib/agents/ruflo/runtime/model-runtime.ts)):
  - Coordinates model loading, unloading, pulls, and inference through a shared lifecycle lease (`withModelLifecycleLease` / `prepareModelForStage`).
  - Tracks live Ollama `/api/ps` residency and host RAM/swap (`AUTOCODER_MAX_RAM_MB`, `AUTOCODER_MAX_CORESIDENT_MODELS`, `AUTOCODER_MEM_PRESSURE_RATIO`) with best-effort pre-eviction before loading larger models.
- **Transactional Incremental Patching & Auto-Repair** ([`incremental-patcher.ts`](./src/lib/agents/ruflo/contracts/incremental-patcher.ts), [`contract-executor.ts`](./src/lib/agents/ruflo/contract-executor.ts), [`contract-self-healer.ts`](./src/lib/agents/ruflo/contract-self-healer.ts)):
  - Applies `<<<<<<< SEARCH / ======= / >>>>>>> REPLACE` edits in place with anchor/hash/overlap/drop guards and section-scoped directive batches (coupling `Project Folder Structure` + `Project Files`).
  - Persists accepted intermediate batch deltas immediately to VFS and defers full cross-section validation until multi-batch assembly completes, with deterministic auto-repair for `Project Files` sync, unclaimed module files, and self-dependencies.
- **Interactive Live Logic Flowchart** ([`logic-flow-builder.ts`](./src/lib/agents/ruflo/logic-flow-builder.ts), [`LogicFlowchartCanvas.tsx`](./src/components/workspace/LogicFlowchartCanvas.tsx)):
  - Builds a 6-lane flow graph (`Features` → `Architecture/Modules` → `UI` → `Backend/APIs` → `Coder Logic & Exports` → `Data & Schema`) from specs, Blueprints, TypeScript/JS AST imports/exports, HTML `<script>`/`<link>` tags, `fetch`/`axios` calls, and Prisma models.
  - Renders **two-way (`⇄`) arrowheads** and consolidated reciprocal edges for `imports`/`exports` and HTML↔script bindings, live coding overlays, and full upstream/downstream chain trace.

---

## Tech Stack

- **Framework**: Next.js 16 (`16.2.10`), React 19 (`19.2.4`), TypeScript 5
- **Styling & UI**: Tailwind CSS v4, Lucide icons, Monaco Editor (`@monaco-editor/react`), Chart.js
- **Database**: SQLite via Prisma 7 (`@prisma/client`, `@prisma/adapter-better-sqlite3`, `better-sqlite3`)
- **Runtime**: Node.js (`tsx` for TypeScript CLI/test execution), Ollama / OpenAI / Anthropic

---

## Getting Started

```bash
npm install
npx prisma generate
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

---

## Available Scripts

| Script | Command | Purpose |
|---|---|---|
| `dev` | `npm run dev` | Start Next.js development server on port `3000` |
| `build` | `npm run build` | Build production Next.js bundle |
| `start` | `npm run start` | Run built Next.js server |
| `lint` | `npm run lint` | Run ESLint |
| `pipeline:check` | `npm run pipeline:check` | Run static pipeline invariant verification (`scripts/check_pipeline_invariants.ts`) |
| `db:prune` | `npm run db:prune` | Prune old records (`scripts/prune_db.ts`) |
| `test` | `npm test` | Run RuFlo & contract unit/integration tests sequentially |
| `test:all` | `npm run test:all` | Run full test suite with `MOCK_INFERENCE=true` + dependency hardening tests |
| `test:contracts` | `npm run test:contracts` | Run contract & RuFlo test suites |

---

## Environment Configuration

| Variable | Default | Notes |
|---|---|---|
| `OLLAMA_HOST` | `http://127.0.0.1:11434` | Ollama API base URL |
| `OLLAMA_MODEL_7B` | `qwen2.5:7b` | `7B` tier model (`Queen`, `Planner`, `Security`, `Reviewer`) |
| `OLLAMA_MODEL_14B` | `qwen2.5-coder:14b` | `14B` tier model (`Architect`, `System`, `Designer`, `Blueprinter`, `Debugger`) |
| `OLLAMA_MODEL_30B` | `qwen3-coder:30b` | `30B` tier model (`Coder`) |
| `AUTOCODER_TIER_ROUTING` | `true` | Set `false` to disable automatic tier routing |
| `AUTOCODER_MAX_RAM_MB` | `20480` | Soft RAM budget (MB) for Ollama model residency checks (`12288` recommended on 16 GB host) |
| `AUTOCODER_MAX_CORESIDENT_MODELS` | `2` | Maximum co-resident models allowed (`1` recommended on 16 GB host) |
| `AUTOCODER_MAX_CONCURRENT_GENERATIONS` | `1` | Maximum parallel generations against local Ollama |
| `AUTOCODER_PREWARM` | `true` | Set `false` on constrained 16 GB hosts to disable background prewarming |
| `OLLAMA_DEFAULT_CTX` | `4096` | Conservative initial context window target |
| `OLLAMA_MAX_CTX` | `16384` | AutoCoder context ceiling (`6144` recommended starting cap on 16 GB host) |
| `AUTOCODER_MEM_PRESSURE_RATIO` | `0.93` | Memory pressure threshold triggering pre-eviction |
| `AUTOCODER_SSD_MAX_MB` | `5120` | SSD cache quota (MB) |
| `AUTOCODER_SSD_CACHE` | `true` | Set `false` to disable SSD AST/summary cache |
| `AUTOCODER_REQUIRE_AUTH` | `false` (`true` in prod) | Enforce strict session authentication outside production |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | unset | Optional cloud LLM provider keys |
| `MOCK_INFERENCE` | unset | Set `true` for deterministic offline test runs |

---

## Documentation Index

- [`docs/README.md`](./docs/README.md) — Canonical index & live code sources of truth
- [`docs/PERSISTENCE_BOUNDARIES.md`](./docs/PERSISTENCE_BOUNDARIES.md) — SQLite / VFS / ArtifactStore / cache source-of-truth matrix
- [`docs/remediation/contract-prompt-disparities.md`](./docs/remediation/contract-prompt-disparities.md) — Resolved contract-prompt disparity inventory (test-referenced)
- [`docs/archive/README.md`](./docs/archive/README.md) — Historical session audits and superseded plans
