/**
 * @fileoverview Barrel module re-exporting specification contract types, extractors,
 * architecture validation, and cross-artifact contradiction checks.
 */

export type {
  ApiEndpointContract,
  ModelContract,
  ProjectContract,
  ContractValidation,
  ContractEvidence,
  ImplementationBoundary,
} from './contracts';
export * from './spec-contract-extract';
export * from './architecture-validator';
export * from './spec-contract-validator';
