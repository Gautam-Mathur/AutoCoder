/**
 * @fileoverview Core TypeScript domain contracts for project specifications, verification
 * diagnostics, audit telemetry, and cross-artifact symbol indexing in the Ruflo pipeline.
 */

/**
 * Describes a single capability within the project contract, along with constructs
 * that are permitted or prohibited when implementing it.
 */
export interface CapabilityDefinition {
  id: string;
  name: string;
  category: 'frontend' | 'backend' | 'database' | 'integration';
  description: string;
  allowedConstructs: string[];
  forbiddenConstructs: string[];
}

/**
 * Captures provenance evidence linking a contract assertion back to a specific
 * source document, field, and extracted value.
 */
export interface ContractEvidence {
  source: string;
  field: string;
  value: string;
  excerpt?: string;
}

/**
 * Defines ownership and runtime boundaries for a subsystem or layer of the project.
 */
export interface ImplementationBoundary {
  id: string;
  kind: 'frontend' | 'backend' | 'database' | 'shared' | 'config';
  ownedFiles: string[];
  entryPoint?: string;
  runtime?: string;
}

/**
 * Contract specification for a single HTTP API endpoint expected in the generated project.
 */
export interface ApiEndpointContract {
  method: string;
  path: string;
  authRequired: boolean;
  requestBody?: string;
  response?: string;
  source?: string;
}

/**
 * Contract specification for a data model and its field-to-type mappings.
 */
export interface ModelContract {
  name: string;
  fields: Record<string, string>;
}

/**
 * Top-level synthesized project contract aggregating stack, database, auth, routing,
 * endpoints, models, dependencies, and module boundaries across specification stages.
 */
export interface ProjectContract {
  contractHash?: string;
  mvpId?: string;
  projectName?: string;
  goal?: string;
  scope?: {
    included: string[];
    excluded: string[];
  };
  constraints?: string[];
  capabilities?: CapabilityDefinition[];
  framework: 'NEXT_APP_ROUTER' | 'NEXT_PAGES_ROUTER' | 'VITE_SPA' | 'REACT_WEBPACK_SPA' | 'STATIC_HTML';
  language: 'typescript' | 'javascript';
  orm: 'prisma' | 'none';
  database: 'sqlite' | 'postgresql' | 'none';
  authentication: {
    required: boolean;
    mechanism?: string;
    evidence?: ContractEvidence[];
  };
  routing: {
    style: 'app' | 'pages' | 'static';
  };
  hasNoBackendDeclaration?: boolean;
  moduleSystem?: 'ESM' | 'COMMONJS';
  entryPoints: string[];
  backendEntryPoints?: string[];
  apiEndpoints: ApiEndpointContract[];
  models: ModelContract[];
  dependencies: string[];
  integrations?: string[];
  implementationBoundaries?: ImplementationBoundary[];
}

/**
 * Outcome of validating a contract or artifact against deterministic invariants.
 */
export interface ContractValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Structured diagnostic emitted by verification stages (spec, blueprint, compiler, runtime, security).
 */
export interface VerificationError {
  code: string;
  source:
    | 'SPEC'
    | 'BLUEPRINT'
    | 'PROJECT'
    | 'PACKAGE'
    | 'PRISMA'
    | 'API'
    | 'FRAMEWORK'
    | 'RUNTIME'
    | 'SECURITY';
  severity: 'ERROR' | 'WARNING';
  message: string;
  file?: string;
  line?: number;
  dependency?: string;
}

/**
 * Lightweight version snapshot entry recording a content hash and diff summary.
 */
export interface VersionRecord {
  timestamp: string;
  hash: string;
  diff: string;
}

/**
 * Execution audit log entry capturing stage timing, token consumption, and outcome status.
 */
export interface AuditLogEntry {
  id: string;
  timestamp: string;
  stage: string;
  durationMs: number;
  tokensConsumed: number;
  status: 'Success' | 'Failed' | 'Triage';
  errorDetails?: string;
}

/**
 * Cross-project symbol index tracking discovered entities, APIs, UI components, and exports.
 */
export interface ProjectKnowledgeIndex {
  entities: string[];
  apis: string[];
  components: string[];
  symbolTable: Record<string, string>;
}
