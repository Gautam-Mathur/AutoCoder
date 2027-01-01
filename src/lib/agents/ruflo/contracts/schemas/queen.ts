/**
 * @fileoverview Contract schema definition for the Queen stage (`plan.md`).
 *
 * Specifies the required headings, logical fields, and mandatory invariants that the
 * Queen orchestration stage must satisfy when producing the initial project plan.
 */
import { CONTRACT_VERSIONS } from '../versions';

/**
 * Schema metadata and invariants governing `QueenOutput` (`plan.md`).
 */
export const QUEEN_SCHEMA = {
  contractName: CONTRACT_VERSIONS.Queen.name,
  version: CONTRACT_VERSIONS.Queen.version,
  format: CONTRACT_VERSIONS.Queen.format,
  requiredSections: CONTRACT_VERSIONS.Queen.requiredHeadings,
  requiredFields: ['projectName', 'projectGoal', 'mvpScope', 'technicalConstraints', 'risks'],
  mandatoryInvariants: [
    'Project name must be a non-empty string',
    'Project goal, MVP scope, technical constraints, and risks must be explicitly defined',
  ],
} as const;
