/**
 * @fileoverview Cross-artifact specification contract validator.
 * Checks `ProjectContract` for authentication contradictions, Express backend topology
 * mismatches, missing database models, Next.js router conflicts, and "No Backend Required"
 * inconsistencies.
 */

import type { ProjectContract, ContractValidation } from './contracts';

/**
 * Returns `true` if `file` matches conventional server entry-point or API route filenames.
 */
function looksLikeServerEntry(file: string): boolean {
  return /(^|\/)(server|api|app|index|main|route)\.(ts|tsx|js|jsx)$/i.test(file) || file.endsWith('/route.ts') || file.endsWith('/route.js');
}

/**
 * Returns `true` if `file` matches conventional frontend HTTP client wrapper filenames.
 */
function looksLikeFrontendClient(file: string): boolean {
  return /(^|\/)(apiClient|client|httpClient)\.(ts|tsx|js|jsx)$/i.test(file);
}

/**
 * Validates a ProjectContract for internal contradictions across specification documents.
 */
export function validateProjectContract(contract: ProjectContract): ContractValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Contradiction Check 1: Authentication Contradictions across Artifacts
  const authEvidence = contract.authentication.evidence || [];
  const noAuthEvidence = authEvidence.filter((e) => e.field === 'authentication' && e.value === 'none');
  const serverAuthEvidence = authEvidence.filter((e) => e.field === 'authentication' && e.value === 'required');

  // Only real server-side auth infrastructure contradicts an explicit declaration of no-auth.
  // Mock auth and UI forms (mock_or_ui) do NOT conflict with no-auth on the backend.
  if (noAuthEvidence.length > 0 && serverAuthEvidence.length > 0) {
    errors.push(
      `Authentication contradiction across specification artifacts. No-auth evidence: ${noAuthEvidence
        .map((e) => `${e.source}=${e.value}`)
        .join(', ')} | Server-Auth required evidence: ${serverAuthEvidence.map((e) => `${e.source}=${e.value}`).join(', ')}`
    );
  }

  // Contradiction Check 2: Authentication Enabled vs No Auth Mechanism
  if (contract.authentication.required && !contract.authentication.mechanism) {
    warnings.push('Authentication is marked as required, but no specific mechanism (JWT/NextAuth/Session) was declared in specs.');
  }

  // Contradiction Check 3: Auth Required on Endpoints when Auth is Disabled globally
  if (!contract.authentication.required) {
    const protectedEndpoints = contract.apiEndpoints.filter((e) => e.authRequired);
    if (protectedEndpoints.length > 0) {
      errors.push(
        `Specification Contradiction: Authentication is set to NONE in high-level plan/architecture, but backend_spec requires auth for endpoints: ${protectedEndpoints
          .map((e) => `${e.method} ${e.path}`)
          .join(', ')}`
      );
    }
  }

  // Contradiction Check 4: Express Backend Topology Contradiction
  const backendBoundary = contract.implementationBoundaries?.find((b) => b.kind === 'backend' || b.runtime === 'express');
  if (backendBoundary || contract.implementationBoundaries?.some((b) => b.runtime === 'express')) {
    const bBoundary = backendBoundary || contract.implementationBoundaries?.find((b) => b.runtime === 'express')!;
    const hasServerEntry = Boolean(bBoundary.entryPoint) || bBoundary.ownedFiles.some(looksLikeServerEntry);
    const onlyClientOrShared =
      bBoundary.ownedFiles.length > 0 &&
      bBoundary.ownedFiles.every(
        (file) =>
          looksLikeFrontendClient(file) ||
          /(^|\/)(types|shared)\//i.test(file) ||
          /(^|\/)types\.(ts|tsx|js|jsx)$/i.test(file) ||
          file.endsWith('/types/index.ts')
      );

    if (!hasServerEntry) {
      errors.push(
        'Backend topology contradiction: Express backend is declared but no server entry point or server-owned implementation file is defined.'
      );
    }

    if (onlyClientOrShared) {
      errors.push(
        'Backend topology contradiction: Express backend contains only frontend/shared files and no server implementation.'
      );
    }
  }

  // Contradiction Check 5: Database Required vs No Models Defined
  if (contract.database !== 'none' && contract.models.length === 0 && contract.apiEndpoints.length > 0) {
    warnings.push(`Database is configured as ${contract.database}, but no database models were parsed from backend_spec.md.`);
  }

  // Contradiction Check 6: App Router vs Pages Router Routing Conflicts
  if (contract.framework === 'NEXT_APP_ROUTER') {
    const invalidPages = contract.entryPoints.filter((e) => e.startsWith('pages/'));
    if (invalidPages.length > 0) {
      errors.push(`Routing Contradiction: Next.js App Router selected, but entry points list Pages Router routes: ${invalidPages.join(', ')}`);
    }
  }

  // Contradiction Check 7: No Backend Required vs Database / Server Infrastructure Contradiction
  if (contract.hasNoBackendDeclaration) {
    if (contract.database !== 'none' || contract.orm !== 'none' || contract.authentication.required) {
      errors.push(
        `Specification Contradiction: backend_spec.md declares "No Backend Required", but project contract requires backend infrastructure (database=${contract.database}, orm=${contract.orm}, authRequired=${contract.authentication.required}).`
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
