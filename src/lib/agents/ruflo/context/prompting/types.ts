export type RaidPromptMode = 'EXECUTION' | 'COLLABORATION';

export type AutonomyTier =
  | 'scaffolded_7b'
  | 'balanced_14b'
  | 'autonomous_30b'
  | 'deterministic';

export type ProvenanceTier =
  | 'USER_REQUIREMENT'
  | 'WORKSPACE_EVIDENCE'
  | 'COMMITTED_DECISION'
  | 'AGENT_ASSUMPTION'
  | 'UNRESOLVED_DISCUSSION';

export interface ProvenanceTaggedSection {
  label: string;
  tier: ProvenanceTier;
  content: string;
}

export interface RaidPromptInput {
  agentName: string;
  mode: RaidPromptMode;
  role: string;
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

export interface ComposedRaidPrompt {
  systemPrompt: string;
  userPrompt: string;
  promptVersion: string;
  policyVersion: string;
  systemPrefixHash: string;
}
