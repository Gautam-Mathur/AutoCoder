/**
 * @fileoverview Contract schema definition for the Blueprinter stage (`blueprint.md`).
 *
 * Defines the required `### File:` section structure and ownership alignment invariants
 * ensuring blueprints strictly correspond to files authorized in `architecture.md`.
 */
import { CONTRACT_VERSIONS } from '../versions';

/**
 * Schema metadata and invariants governing `BlueprintOutput` (`blueprint.md`).
 */
export const BLUEPRINTER_SCHEMA = {
  contractName: CONTRACT_VERSIONS.Blueprinter.name,
  version: CONTRACT_VERSIONS.Blueprinter.version,
  format: CONTRACT_VERSIONS.Blueprinter.format,
  requiredSections: CONTRACT_VERSIONS.Blueprinter.requiredHeadings,
  requiredFields: ['files'],
  mandatoryInvariants: [
    'Blueprints must cover all implementation files owned by modules in architecture.md',
    'Each ### File: section must declare Owner Module matching architecture.md ownership',
  ],
} as const;
