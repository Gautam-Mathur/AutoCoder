/**
 * @file Type definitions for the RAID+ prompt composition framework.
 * Defines execution modes, model autonomy tiers, provenance authority tiers,
 * and input/output contracts for `composeRaidPrompt`.
 */
/** Supported execution mode for RAID+ prompt composition. */
export type RaidPromptMode = 'EXECUTION';

/** Model capability/scaffolding tier controlling core mode guideline phrasing. */
export type AutonomyTier =
  | 'scaffolded_7b'
  | 'balanced_14b'
  | 'autonomous_30b'
  | 'deterministic';

/** Authority rank assigned to contextual sections injected into `userPrompt`. */
export type ProvenanceTier =
  | 'USER_REQUIREMENT'
  | 'WORKSPACE_EVIDENCE'
  | 'AGENT_ASSUMPTION';

/** Labeled data block annotated with its {@link ProvenanceTier}. */
export interface ProvenanceTaggedSection {
  label: string;
  tier: ProvenanceTier;
  content: string;
}

/** Input parameters accepted by {@link composeRaidPrompt}. */
export interface RaidPromptInput {
  agentName: string;
  mode: RaidPromptMode;
  role: string;
  /** Stable professional identity and decision perspective; never invocation-specific. */
  identity: string;
  specialization: string;
  roleBoundaries?: readonly string[];
  autonomyTier?: AutonomyTier;
  /** Optional legacy or stage-specific base instructions preserved in systemPrompt (stable per agent/mode). */
  baseSystemPrompt?: string;
  /** Static runtime constraints injected into systemPrompt (must NEVER vary by targetFile or attempt). */
  staticConstraints?: string;
  /** Tool signature used only for prefix cache keying. */
  toolsSignature?: string;
  /** Static tool protocol guidance injected into systemPrompt (must NEVER interpolate targetFile). */
  staticToolsGuidance?: string;
  /** Static mode/role suffix inside systemPrompt (e.g. SECURITY_BOUNDARY_NOTICE). */
  modeSystemSuffix?: string;
  /** Dynamic per-invocation Action (A) placed strictly in userPrompt. */
  action: string;
  /** Dynamic task guidelines selected for this call (I - dynamic), placed strictly in userPrompt. */
  taskGuidelines?: readonly string[];
  /** Dynamic Data payload (D) or pre-built provenance-tagged sections placed strictly in userPrompt. */
  dataContent?: string;
  provenanceSections?: readonly ProvenanceTaggedSection[];
}

/** Output bundle returned by {@link composeRaidPrompt} with version and prefix hash metadata. */
export interface ComposedRaidPrompt {
  systemPrompt: string;
  userPrompt: string;
  promptVersion: string;
  policyVersion: string;
  systemPrefixHash: string;
}
