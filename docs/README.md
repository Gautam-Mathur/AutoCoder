# AutoCoder Canonical Documentation Index

This directory tracks **authoritative** repository documentation. Historical RCA notes, past run audits, and superseded remediation plans have been moved to [`docs/archive/`](./archive/README.md) so implementation decisions always rely on live code contracts rather than stale markdown specs.

## Authoritative Sources of Truth (in Code)
1. **Stage Contracts, Patching & Graph**: [`src/lib/agents/ruflo/contracts/`](../src/lib/agents/ruflo/contracts/) (`registry.ts`, `stage-graph.ts`, `versions.ts`, `schemas/`, `incremental-patcher.ts`, `incremental-patcher-core.ts`)
2. **Stage Execution & Deterministic Repair**: [`src/lib/agents/ruflo/contract-executor.ts`](../src/lib/agents/ruflo/contract-executor.ts), [`src/lib/agents/ruflo/contract-self-healer.ts`](../src/lib/agents/ruflo/contract-self-healer.ts), & [`src/lib/agents/ruflo/orchestrator.ts`](../src/lib/agents/ruflo/orchestrator.ts)
3. **Database Schema**: [`prisma/schema.prisma`](../prisma/schema.prisma)
4. **Persistence Boundaries & Caching**: [`docs/PERSISTENCE_BOUNDARIES.md`](./PERSISTENCE_BOUNDARIES.md), [`src/lib/agents/ruflo/vfs.ts`](../src/lib/agents/ruflo/vfs.ts), [`src/lib/agents/ruflo/artifact-store.ts`](../src/lib/agents/ruflo/artifact-store.ts), & [`src/lib/agents/ruflo/cache/ssd-cache-manager.ts`](../src/lib/agents/ruflo/cache/ssd-cache-manager.ts)
5. **LLM Routing, Residency & Health**: [`src/lib/agents/inference.ts`](../src/lib/agents/inference.ts), [`src/lib/agents/ruflo/runtime/model-router.ts`](../src/lib/agents/ruflo/runtime/model-router.ts), [`src/lib/agents/ruflo/runtime/model-runtime.ts`](../src/lib/agents/ruflo/runtime/model-runtime.ts), & [`src/lib/agents/provider-health.ts`](../src/lib/agents/provider-health.ts)
6. **Meeting Room & Grounded Draft Review**: [`docs/MEETING_ROOM.md`](./MEETING_ROOM.md), [`src/lib/agents/ruflo/meeting-room/deliberation-engine.ts`](../src/lib/agents/ruflo/meeting-room/deliberation-engine.ts), & [`src/lib/agents/ruflo/meeting-room/draft-review-grounding.ts`](../src/lib/agents/ruflo/meeting-room/draft-review-grounding.ts)
7. **Live Logic Flowchart**: [`src/lib/agents/ruflo/logic-flow-builder.ts`](../src/lib/agents/ruflo/logic-flow-builder.ts), [`src/lib/agents/ruflo/logic-flow-types.ts`](../src/lib/agents/ruflo/logic-flow-types.ts), & [`src/components/workspace/LogicFlowchartCanvas.tsx`](../src/components/workspace/LogicFlowchartCanvas.tsx)
8. **Active Remediation Inventory (Test-Referenced)**: [`docs/remediation/contract-prompt-disparities.md`](./remediation/contract-prompt-disparities.md)
9. **Runtime & Static Invariant Checks**: `npm run pipeline:check` and `npm test`
