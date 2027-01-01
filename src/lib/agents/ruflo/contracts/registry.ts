/**
 * @fileoverview Stage contract registry and input-policy resolver for the Ruflo pipeline.
 *
 * Maps every `StageName` to its expected upstream input artifacts (with compatibility
 * minimums, trust thresholds, and missing-input policies) and its output artifact contract.
 */
import { CONTRACT_VERSIONS, StageName } from './versions';
export type { StageName };

/**
 * Minimum provenance trust level required for an upstream artifact or context input.
 */
export type ProvenanceMinimumTrust =
  | 'AGENT_ASSUMPTION'
  | 'COMMITTED_DECISION'
  | 'WORKSPACE_EVIDENCE'
  | 'USER_REQUIREMENT';

/**
 * Policy action taken when a declared input artifact is absent at stage execution time.
 */
export type MissingInputBehaviour = 'BLOCK' | 'WARN' | 'USE_FALLBACK';

/**
 * Classification tier indicating whether an input artifact is mandatory, recommended, or optional.
 */
export type InputPolicyTier = 'REQUIRED' | 'RECOMMENDED' | 'OPTIONAL';

/**
 * Specification for a single upstream artifact consumed by a pipeline stage.
 */
export type StageInputArtifact = {
  name: string;
  contract: string;
  minVersion: string;
  tier?: InputPolicyTier;
  purpose?: string;
  minimumTrust?: ProvenanceMinimumTrust;
  missingBehaviour?: MissingInputBehaviour;
};

/**
 * Normalized input requirement entry exposed by `getStageInputPolicy`.
 */
export interface ArtifactRequirementPolicy {
  artifactType: string;
  contract: string;
  minVersion: string;
  purpose: string;
  minimumTrust: ProvenanceMinimumTrust;
  missingBehaviour: MissingInputBehaviour;
}

/**
 * Tiered input policy summary for a stage, separating required, recommended,
 * and optional artifacts alongside permitted fallback context sources.
 */
export interface StageInputPolicy {
  required: ArtifactRequirementPolicy[];
  recommended: ArtifactRequirementPolicy[];
  optional: ArtifactRequirementPolicy[];
  fallbackSources: Array<
    'architecture.md' | 'workspace_vfs' | 'committed_decisions' | 'user_requirements'
  >;
}

/**
 * Specification for the canonical artifact produced and validated by a pipeline stage.
 */
export type StageOutputArtifact = {
  name: string;
  contract: string;
  version: string;
  outputFormat: 'markdown' | 'json';
  requiredHeadings: readonly string[];
  parserId: string;
};

/**
 * Complete input/output contract declaration for a single pipeline stage.
 */
export type StageContract = {
  name: StageName;
  version: string;
  inputArtifacts: StageInputArtifact[];
  outputArtifact: StageOutputArtifact;
};

/**
 * Authoritative mapping from every `StageName` to its `StageContract`.
 * Input declarations align with `CANONICAL_STAGE_GRAPH` and `CONTRACT_VERSIONS`.
 */
export const STAGE_CONTRACTS: Record<StageName, StageContract> = {
  Queen: {
    name: 'Queen',
    version: CONTRACT_VERSIONS.Queen.version,
    inputArtifacts: [],
    outputArtifact: {
      name: CONTRACT_VERSIONS.Queen.outputArtifactName,
      contract: CONTRACT_VERSIONS.Queen.name,
      version: CONTRACT_VERSIONS.Queen.version,
      outputFormat: CONTRACT_VERSIONS.Queen.format,
      requiredHeadings: CONTRACT_VERSIONS.Queen.requiredHeadings,
      parserId: CONTRACT_VERSIONS.Queen.parserId,
    },
  },
  Planner: {
    name: 'Planner',
    version: CONTRACT_VERSIONS.Planner.version,
    inputArtifacts: [
      {
        name: 'plan.md',
        contract: CONTRACT_VERSIONS.Queen.name,
        minVersion: CONTRACT_VERSIONS.Queen.version,
      },
    ],
    outputArtifact: {
      name: CONTRACT_VERSIONS.Planner.outputArtifactName,
      contract: CONTRACT_VERSIONS.Planner.name,
      version: CONTRACT_VERSIONS.Planner.version,
      outputFormat: CONTRACT_VERSIONS.Planner.format,
      requiredHeadings: CONTRACT_VERSIONS.Planner.requiredHeadings,
      parserId: CONTRACT_VERSIONS.Planner.parserId,
    },
  },
  Architect: {
    name: 'Architect',
    version: CONTRACT_VERSIONS.Architect.version,
    inputArtifacts: [
      {
        name: 'requirements.md',
        contract: CONTRACT_VERSIONS.Planner.name,
        minVersion: CONTRACT_VERSIONS.Planner.version,
      },
      {
        name: 'plan.md',
        contract: CONTRACT_VERSIONS.Queen.name,
        minVersion: CONTRACT_VERSIONS.Queen.version,
      },
    ],
    outputArtifact: {
      name: CONTRACT_VERSIONS.Architect.outputArtifactName,
      contract: CONTRACT_VERSIONS.Architect.name,
      version: CONTRACT_VERSIONS.Architect.version,
      outputFormat: CONTRACT_VERSIONS.Architect.format,
      requiredHeadings: CONTRACT_VERSIONS.Architect.requiredHeadings,
      parserId: CONTRACT_VERSIONS.Architect.parserId,
    },
  },
  System: {
    name: 'System',
    version: CONTRACT_VERSIONS.System.version,
    inputArtifacts: [
      {
        name: 'architecture.md',
        contract: CONTRACT_VERSIONS.Architect.name,
        minVersion: CONTRACT_VERSIONS.Architect.version,
      },
      {
        name: 'requirements.md',
        contract: CONTRACT_VERSIONS.Planner.name,
        minVersion: CONTRACT_VERSIONS.Planner.version,
      },
    ],
    outputArtifact: {
      name: CONTRACT_VERSIONS.System.outputArtifactName,
      contract: CONTRACT_VERSIONS.System.name,
      version: CONTRACT_VERSIONS.System.version,
      outputFormat: CONTRACT_VERSIONS.System.format,
      requiredHeadings: CONTRACT_VERSIONS.System.requiredHeadings,
      parserId: CONTRACT_VERSIONS.System.parserId,
    },
  },
  Designer: {
    name: 'Designer',
    version: CONTRACT_VERSIONS.Designer.version,
    inputArtifacts: [
      {
        name: 'architecture.md',
        contract: CONTRACT_VERSIONS.Architect.name,
        minVersion: CONTRACT_VERSIONS.Architect.version,
      },
      {
        name: 'requirements.md',
        contract: CONTRACT_VERSIONS.Planner.name,
        minVersion: CONTRACT_VERSIONS.Planner.version,
      },
    ],
    outputArtifact: {
      name: CONTRACT_VERSIONS.Designer.outputArtifactName,
      contract: CONTRACT_VERSIONS.Designer.name,
      version: CONTRACT_VERSIONS.Designer.version,
      outputFormat: CONTRACT_VERSIONS.Designer.format,
      requiredHeadings: CONTRACT_VERSIONS.Designer.requiredHeadings,
      parserId: CONTRACT_VERSIONS.Designer.parserId,
    },
  },
  Blueprinter: {
    name: 'Blueprinter',
    version: CONTRACT_VERSIONS.Blueprinter.version,
    inputArtifacts: [
      {
        name: 'architecture.md',
        contract: CONTRACT_VERSIONS.Architect.name,
        minVersion: CONTRACT_VERSIONS.Architect.version,
        tier: 'REQUIRED',
        purpose: 'Module structure and system design skeleton',
        minimumTrust: 'WORKSPACE_EVIDENCE',
        missingBehaviour: 'BLOCK',
      },
      {
        name: 'backend_spec.md',
        contract: CONTRACT_VERSIONS.System.name,
        minVersion: CONTRACT_VERSIONS.System.version,
        tier: 'OPTIONAL',
        purpose: 'Backend schema and API contract when project includes a backend layer',
        minimumTrust: 'AGENT_ASSUMPTION',
        missingBehaviour: 'WARN',
      },
      {
        name: 'ui_spec.md',
        contract: CONTRACT_VERSIONS.Designer.name,
        minVersion: CONTRACT_VERSIONS.Designer.version,
        tier: 'OPTIONAL',
        purpose: 'Frontend UI routes and component hierarchy when project includes a UI layer',
        minimumTrust: 'AGENT_ASSUMPTION',
        missingBehaviour: 'WARN',
      },
    ],
    outputArtifact: {
      name: CONTRACT_VERSIONS.Blueprinter.outputArtifactName,
      contract: CONTRACT_VERSIONS.Blueprinter.name,
      version: CONTRACT_VERSIONS.Blueprinter.version,
      outputFormat: CONTRACT_VERSIONS.Blueprinter.format,
      requiredHeadings: CONTRACT_VERSIONS.Blueprinter.requiredHeadings,
      parserId: CONTRACT_VERSIONS.Blueprinter.parserId,
    },
  },
  Coder: {
    name: 'Coder',
    version: CONTRACT_VERSIONS.Coder.version,
    inputArtifacts: [
      {
        name: 'blueprint.md',
        contract: CONTRACT_VERSIONS.Blueprinter.name,
        minVersion: CONTRACT_VERSIONS.Blueprinter.version,
        tier: 'REQUIRED',
        purpose: 'Authorized file ownership and dependency graph',
        minimumTrust: 'WORKSPACE_EVIDENCE',
        missingBehaviour: 'BLOCK',
      },
      {
        name: 'architecture.md',
        contract: CONTRACT_VERSIONS.Architect.name,
        minVersion: CONTRACT_VERSIONS.Architect.version,
        tier: 'RECOMMENDED',
        purpose: 'Cross-module architecture and runtime constraints',
        minimumTrust: 'WORKSPACE_EVIDENCE',
        missingBehaviour: 'BLOCK',
      },
      {
        name: 'backend_spec.md',
        contract: CONTRACT_VERSIONS.System.name,
        minVersion: CONTRACT_VERSIONS.System.version,
        tier: 'OPTIONAL',
        purpose: 'Conditional backend specification when project includes server routes or database persistence',
        minimumTrust: 'AGENT_ASSUMPTION',
        missingBehaviour: 'WARN',
      },
      {
        name: 'ui_spec.md',
        contract: CONTRACT_VERSIONS.Designer.name,
        minVersion: CONTRACT_VERSIONS.Designer.version,
        tier: 'OPTIONAL',
        purpose: 'Conditional UI specification when project includes client views',
        minimumTrust: 'AGENT_ASSUMPTION',
        missingBehaviour: 'WARN',
      },
    ],
    outputArtifact: {
      name: CONTRACT_VERSIONS.Coder.outputArtifactName,
      contract: CONTRACT_VERSIONS.Coder.name,
      version: CONTRACT_VERSIONS.Coder.version,
      outputFormat: CONTRACT_VERSIONS.Coder.format,
      requiredHeadings: CONTRACT_VERSIONS.Coder.requiredHeadings,
      parserId: CONTRACT_VERSIONS.Coder.parserId,
    },
  },
  Tester: {
    name: 'Tester',
    version: CONTRACT_VERSIONS.Tester.version,
    inputArtifacts: [
      {
        name: 'workspace.manifest.json',
        contract: CONTRACT_VERSIONS.Coder.name,
        minVersion: CONTRACT_VERSIONS.Coder.version,
      },
    ],
    outputArtifact: {
      name: CONTRACT_VERSIONS.Tester.outputArtifactName,
      contract: CONTRACT_VERSIONS.Tester.name,
      version: CONTRACT_VERSIONS.Tester.version,
      outputFormat: CONTRACT_VERSIONS.Tester.format,
      requiredHeadings: CONTRACT_VERSIONS.Tester.requiredHeadings,
      parserId: CONTRACT_VERSIONS.Tester.parserId,
    },
  },
  Debugger: {
    name: 'Debugger',
    version: CONTRACT_VERSIONS.Debugger.version,
    inputArtifacts: [
      {
        name: 'test_report.md',
        contract: CONTRACT_VERSIONS.Tester.name,
        minVersion: CONTRACT_VERSIONS.Tester.version,
      },
      {
        name: 'workspace.manifest.json',
        contract: CONTRACT_VERSIONS.Coder.name,
        minVersion: CONTRACT_VERSIONS.Coder.version,
      },
    ],
    outputArtifact: {
      name: CONTRACT_VERSIONS.Debugger.outputArtifactName,
      contract: CONTRACT_VERSIONS.Debugger.name,
      version: CONTRACT_VERSIONS.Debugger.version,
      outputFormat: CONTRACT_VERSIONS.Debugger.format,
      requiredHeadings: CONTRACT_VERSIONS.Debugger.requiredHeadings,
      parserId: CONTRACT_VERSIONS.Debugger.parserId,
    },
  },
  Reviewer: {
    name: 'Reviewer',
    version: CONTRACT_VERSIONS.Reviewer.version,
    inputArtifacts: [
      {
        name: 'test_report.md',
        contract: CONTRACT_VERSIONS.Tester.name,
        minVersion: CONTRACT_VERSIONS.Tester.version,
      },
      {
        name: 'architecture.md',
        contract: CONTRACT_VERSIONS.Architect.name,
        minVersion: CONTRACT_VERSIONS.Architect.version,
      },
      {
        name: 'workspace.manifest.json',
        contract: CONTRACT_VERSIONS.Coder.name,
        minVersion: CONTRACT_VERSIONS.Coder.version,
      },
    ],
    outputArtifact: {
      name: CONTRACT_VERSIONS.Reviewer.outputArtifactName,
      contract: CONTRACT_VERSIONS.Reviewer.name,
      version: CONTRACT_VERSIONS.Reviewer.version,
      outputFormat: CONTRACT_VERSIONS.Reviewer.format,
      requiredHeadings: CONTRACT_VERSIONS.Reviewer.requiredHeadings,
      parserId: CONTRACT_VERSIONS.Reviewer.parserId,
    },
  },
  Security: {
    name: 'Security',
    version: CONTRACT_VERSIONS.Security.version,
    inputArtifacts: [
      {
        name: 'workspace.manifest.json',
        contract: CONTRACT_VERSIONS.Coder.name,
        minVersion: CONTRACT_VERSIONS.Coder.version,
      },
      {
        name: 'architecture.md',
        contract: CONTRACT_VERSIONS.Architect.name,
        minVersion: CONTRACT_VERSIONS.Architect.version,
      },
    ],
    outputArtifact: {
      name: CONTRACT_VERSIONS.Security.outputArtifactName,
      contract: CONTRACT_VERSIONS.Security.name,
      version: CONTRACT_VERSIONS.Security.version,
      outputFormat: CONTRACT_VERSIONS.Security.format,
      requiredHeadings: CONTRACT_VERSIONS.Security.requiredHeadings,
      parserId: CONTRACT_VERSIONS.Security.parserId,
    },
  },
};

/**
 * Looks up the registered `StageContract` for `stageName`, throwing if unknown.
 */
export function getStageContract(stageName: string): StageContract {
  const contract = STAGE_CONTRACTS[stageName as StageName];
  if (!contract) {
    throw new Error(`Unknown stage contract requested: ${stageName}`);
  }
  return contract;
}

/**
 * Expands a stage's declared `inputArtifacts` into tiered `REQUIRED`, `RECOMMENDED`,
 * and `OPTIONAL` policy lists with default trust and missing-input behaviours.
 */
export function getStageInputPolicy(stageName: string): StageInputPolicy {
  const contract = getStageContract(stageName);
  const required: ArtifactRequirementPolicy[] = [];
  const recommended: ArtifactRequirementPolicy[] = [];
  const optional: ArtifactRequirementPolicy[] = [];

  for (const input of contract.inputArtifacts) {
    // Default omitted metadata conservatively to WORKSPACE_EVIDENCE trust and BLOCK on missing.
    const policyItem: ArtifactRequirementPolicy = {
      artifactType: input.name,
      contract: input.contract,
      minVersion: input.minVersion,
      purpose: input.purpose || `Upstream artifact ${input.name} (${input.contract})`,
      minimumTrust: input.minimumTrust || 'WORKSPACE_EVIDENCE',
      missingBehaviour: input.missingBehaviour || 'BLOCK',
    };
    const tier = input.tier || 'REQUIRED';
    if (tier === 'OPTIONAL') {
      optional.push(policyItem);
    } else if (tier === 'RECOMMENDED') {
      recommended.push(policyItem);
    } else {
      required.push(policyItem);
    }
  }

  return {
    required,
    recommended,
    optional,
    fallbackSources: [
      'architecture.md',
      'workspace_vfs',
      'committed_decisions',
      'user_requirements',
    ],
  };
}
