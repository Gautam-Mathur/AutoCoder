# AutoCoder Meeting Room — Collaborative AI Development Environment

The **AutoCoder Meeting Room** embeds a real-time, context-aware collaborative workspace directly into AutoCoder's existing RuFlo coding pipeline.

## Architecture Overview

- **Persistence (`prisma/schema.prisma`)**: Uses AutoCoder's local SQLite/Prisma database (`MeetingRoom`, `MeetingParticipant`, `MeetingThread`, `MeetingMessage`, `MeetingDecisionRecord`, `WorkspaceFileLock`, `WorkspaceFileActivity`) tied directly to `Conversation` and `PipelineRun`.
- **Agent Registry Integration (`directory.ts`)**: Derives participating agents exclusively from AutoCoder's canonical `AGENT_DEFS` in `src/lib/agents/ruflo/agents.ts` (zero duplicate registry).
- **Selective Collaboration Engine (`collaboration-engine.ts`)**: Uses `selectRelevantAgents` to wake only relevant specialists based on `@mentions`, file domain, and topic category, invoking AutoCoder's existing inference layer with `SECURITY_BOUNDARY_NOTICE`, selective `getRelevantMeetingContext`, and a `7B` tier minimum for routed collaboration turns.
- **Grounded Draft Review & Regression Lock (`deliberation-engine.ts`, `draft-review-grounding.ts`)**: Runs pre-finalization collective reviews (`LEVEL_3_COLLECTIVE` / Pass-1 & Pass-2) with full-section coverage, structured multi-finding validation (`hasContribution`, `findings[]`), deterministic requirement/security invariant grounding (`SEC-INV-*`), persistent `FND-*` identity tracking, and `[REINTRODUCED]` critical regression blocking.
- **Stage Inflow Q&A & Transactional Patching (`contract-executor.ts`, `contracts/incremental-patcher.ts`)**: Runs upstream inflow clarification before stage execution and applies accepted revision fixes via section-scoped `SEARCH/REPLACE` patches (persisting intermediate batch deltas cleanly to VFS and deferring full cross-section validation until final batch assembly).
- **Shared Collaborative Development (`shared-workspace.ts`)**: Wraps `vfs.ts` (`writeVirtualFile`, `applyDiff`, `readVirtualFile`) with per-file locks (enabling parallel edits on unrelated files), `expectedBaseHash` optimistic concurrency conflict detection, previous version preservation, and `WorkspaceFileActivity` attribution while strictly enforcing all existing VFS and `StageExecution` security boundaries.
- **Lifecycle Hooks (`orchestrator.ts` & `agent-runner.ts`)**: Automatically opens rooms on `START`, restores preserved context on `RESUME`, injects selective context into active stage prompts, and archives rooms (`status = "ARCHIVED"`) upon `COMPLETE` or `CANCELLED`, prohibiting autonomous agent messages post-completion.
- **UI & API (`/meeting-room`, `/api/meeting-room/*`)**: Real-time SSE-backed 3-column engineering interface with Active/Archived rooms, threaded discussions, code snippets, Decision Records, Shared Code Activity/Conflict monitor, and Human participation.

## Feature Flag

Set `AUTOCODER_MEETING_ROOM=false` in the environment or `"meetingRoomEnabled": false` in `settings.json` to disable Meeting Room creation, tools, and autonomous routing.

## Security & Authority Boundaries

- Meeting Room messages are marked `isUntrustedContext: true` and cannot grant filesystem permissions, modify token budgets, alter agent identities, or bypass pipeline verification/release gates (`VerificationRun` / `GateDecision`).
- Tool calls in `toolbox.ts` (`meeting_room_*`) strictly use trusted runtime `context.stageName` for authorship and enforce `AGENT_DEFS[stageName].tools` allowlists.
