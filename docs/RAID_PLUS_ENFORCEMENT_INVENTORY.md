# RAID+ Enforcement & Formatting Inventory Matrix (Phase 0)

Baseline commit: `9ad7016` (`src/lib/agents/ruflo/stage-acceptance.ts`, `contracts/registry.ts`, `contracts/versions.ts`, `agents.ts`, `vfs.ts`).

| Stage | Check / Requirement | Source | Classification | Target RAID+ Phase |
| :--- | :--- | :--- | :--- | :--- |
| **All Runtime** | Path sanitization & symlink/root containment | `vfs.ts` (`sanitizePath`, `assertValidConversationId`) | **Hard Runtime Gate** | Never relax |
| **All Runtime** | Control-plane artifact write protection | `vfs.ts` (`isControlPlaneArtifact`) | **Hard Runtime Gate** | Never relax |
| **All Runtime** | Active `pipelineRunId` + `RUNNING` `stageExecutionId` mutation check | `vfs.ts` (`assertAuthorizedFileMutation`) | **Hard Runtime Gate** | Never relax |
| **All Runtime** | Deterministic / read-only stage tool restriction | `agents.ts` (`resolveStageTools`) | **Hard Runtime Gate** | Never relax |
| **All Runtime** | Final prompt integrity checks (#1–#14 including #13 authority leak & #11 token cap) | `context/context-integrity-gate.ts` | **Hard Runtime Gate** | Phase 4 (tighten provenance checks) |
| **All Stages** | Stage `inputArtifacts` presence & minVersion | `contracts/registry.ts`, `contracts/compatibility.ts` | **Tiered Policy** (`BLOCK` vs `WARN`/`USE_FALLBACK`) | Phase 4 |
| **All Stages** | `systemPrompt` hash inside stage fingerprint | `contracts/fingerprints.ts:59` | **Decouple (Telemetry Only)** | Phase 3 |
| **Queen** | `### Project Name`, `### Project Goal`, `### Technical Constraints`, `### Risks` non-empty | `stage-acceptance.ts:59-128` | **Semantic Criterion** (alias/prose flexible) | Phase 3 / 7 |
| **Queen** | Scope (`### Operational Scope` or `### MVP Scope`) + optional `FR-*` IDs | `stage-acceptance.ts:79-118` | **Compact Machine Block / Alias** | Phase 3 |
| **Planner** | `### Features`, `### Functional Requirements` (`FR-*`), `### Acceptance Criteria` | `stage-acceptance.ts:130-161` | **Compact Machine Block** (`FR-*` IDs) + **Semantic Criterion** | Phase 3 / 7 |
| **Architect** | `### Tech Stack` (Frontend/Backend/Database/ORM), `### Project Folder Structure`, `### Project Files`, `### Modules` single-owner partition, `### Conventions`, no dependency cycles | `stage-acceptance.ts:164-201`, `architecture-validator.ts` | **Compact Machine Block** (`Project Files` + `Modules` ownership) + **Hard Integrity Check** (no contradiction with `requirements.md`) | Phase 3 / 6 |
| **System** | `### No Backend Required` OR `### Database Design` / `Seed Data` / `API Endpoints`; API file paths exist in `architecture.md`; consistency with `validateProjectContract` | `stage-acceptance.ts:203-278` | **Conditional / Semantic Criterion** + **Cross-Spec Contradiction Gate** | Phase 3 / 4 |
| **Designer** | `### Design System`, `### Pages`, `### Components`, `### Global Feedback`, UI feature traceability (`Feature-*` / `FR-*` or `### Non-UI Requirements`) | `stage-acceptance.ts:280-358` | **Conditional / Semantic Criterion** (`Non-UI` exemption kept) | Phase 3 / 4 / 7 |
| **Blueprinter** | Authorized file partition (`computeAuthorizedFileSet`), `### File:` sections, acyclic local import DAG (`validateBlueprintGraph`), `Exports: None` boilerplate rules | `stage-acceptance.ts:360-396`, `blueprint-graph.ts` | **Compact Machine Block** (`### File:` edges/ownership) + **Formatting-Only** (`Exports: None` retired) | Phase 3 / 6 |
| **Coder** | Strict `WorkspaceManifest` JSON, path/control-plane scope match, per-file Commit-on-Accept | `stage-acceptance.ts:398-426`, `contracts/schemas/coder.ts` | **Hard Runtime Gate** + **Compact Machine Block** (`manifest`) | Phase 2 / 6 (Tier A helper auto-grant) |
| **Tester** | Deterministic runner output + `workspaceHash` parity + `VerificationRun` persistence | `stage-acceptance.ts:428-456`, `repair-coordinator.ts` | **Hard Runtime Gate** | Never relax |
| **Debugger** | `parseDebuggerOutput`, control-plane patch prohibition (`Patches Applied`), JS TS8010/TS8011 rules | `stage-acceptance.ts:458-484`, `registry/Debugger.ts` | **Hard Runtime Gate** (paths/syntax) + **Semantic Criterion** (diagnostics) | Phase 2 |
| **Security** | `parseSecurityOutput`, `workspaceHash` parity, `validateSecurityGate` blocking parity, external CDN & cited file verification | `stage-acceptance.ts:518-602` | **Hard Runtime Gate** | Never relax (`7B` scaffold kept in Phase 7) |
| **Reviewer** | `parseReviewerOutput`, `workspaceHash` parity, quality score / conformance / coverage (`< 80` = remediation warning) | `stage-acceptance.ts:604-636` | **Hard Runtime Gate** (`workspaceHash`) + **Semantic Criterion** | Phase 7 (`7B` scaffold kept) |
| **Prompts (`7B`/`14B`/`30B`)** | Heading order, `"start with ### ... nothing before it"` bans, conversational preambles, `targetFile` inside `systemPrompt` | `registry/*.ts`, `agent-runner.ts` | **Formatting-Only / KV-Cache Optimization** (retire brittle order bans; move dynamic fields to `userPrompt`) | Phase 1 / 2 / 7 |
