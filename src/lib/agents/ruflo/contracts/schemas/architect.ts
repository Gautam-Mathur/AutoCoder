/**
 * @fileoverview Contract schema and authoritative requirement source definitions for the
 * Architect stage (`architecture.md`).
 *
 * Defines accepted module header/bullet formats, required vs. optional module fields,
 * empty-module policies, and structural ownership/DAG invariants enforced during validation.
 */
import { CONTRACT_VERSIONS } from '../versions';

/**
 * Authoritative upstream sources consulted when grounding architectural requirements
 * and validating against requirement inflation or false-positive rejections.
 */
export const AUTHORITATIVE_REQUIREMENT_SOURCES = {
  functionalRequirements: ['plan.md', 'requirements.md', 'user_prompt'] as const,
  authentication: ['plan.md', 'requirements.md', 'user_prompt'] as const,
  architectureStructure: 'ARCHITECT_SCHEMA',
  stageContracts: 'STAGE_CONTRACTS',
} as const;

/**
 * Schema metadata, module contract rules, and mandatory structural invariants for `ArchitectureOutput`.
 */
export const ARCHITECT_SCHEMA = {
  contractName: CONTRACT_VERSIONS.Architect.name,
  version: CONTRACT_VERSIONS.Architect.version,
  format: CONTRACT_VERSIONS.Architect.format,
  requiredSections: CONTRACT_VERSIONS.Architect.requiredHeadings,
  requiredFields: ['techStack', 'treeFiles', 'projectFiles', 'modules', 'conventions'],
  // Accepted markdown representations and field policies for entries under `### Modules`.
  moduleContract: {
    headerFormats: [
      '**Module Name**',
      '### Module Name',
      '#### Module Name',
      '- **Module Name**',
      '1. **Module Name**',
    ],
    requiredFields: ['Responsibility', 'Owned Files'] as const,
    optionalFields: ['Depends On', 'Supports Features', 'Module Type', 'Inputs', 'Outputs', 'Responsible Agent'] as const,
    fieldFormats: {
      supportsBoldLabels: true,
      supportsAsteriskBullets: true,
      supportsCommaSeparated: true,
      supportsMultilineBullets: true,
      supportsOptionalDependencyAndFeatureFields: true,
      supportsExplicitLogicalNonFileOwningModule: true,
    },
    // Conceptual shell modules with bare "Owned Files: None" are rejected unless explicitly marked Logical.
    emptyModulePolicy:
      'Every declared module MUST own concrete files from Project Folder Structure OR explicitly declare itself a logical non-file-owning module ("- Module Type: Logical" or "- Owned Files: Logical Module (No Files)"). Bare "Owned Files: None" conceptual shells and placeholder filenames are forbidden.',
  },
  mandatoryInvariants: [
    'Every implementation/framework-managed file must have exactly one module owner',
    'Every declared module must have a non-empty Responsibility and at least one legitimate Owned Files entry present in Project Folder Structure and Project Files',
    'Depends On and Supports Features are optional module fields (defaulting to None / empty when omitted)',
    'Every Owned Files entry must exist in Project Folder Structure and Project Files',
    'Every Depends On value must match a declared architecture module without cycles',
    'Invalid Next.js dynamic segment [...] is forbidden',
    'Standard Next.js public assets belong in root-level public/',
  ],
} as const;
