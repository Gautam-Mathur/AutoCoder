/**
 * @file File classification policy for architecture validation and Coder generation.
 * Categorizes project paths into implementation, framework, static-asset, config,
 * schema, or documentation classes to determine module ownership and build rules.
 */
/**
 * Functional category of a project file within `architecture.md` governance.
 */
export type ArchitectureFileClass =
  | 'implementation'
  | 'framework'
  | 'static-asset'
  | 'config'
  | 'schema'
  | 'documentation';

/**
 * Resolved policy metadata for a project file path.
 */
export interface ArchitectureFilePolicy {
  path: string;
  class: ArchitectureFileClass;
  requiresModuleOwnership: boolean;
}

/**
 * Root/build configuration filenames exempt from module ownership requirements.
 */
const EXEMPT_CONFIG_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig.json',
  'tsconfig.node.json',
  'next-env.d.ts',
  'components.json',
  'vite.config.ts',
  'vite.config.js',
  'vite.config.mjs',
  'next.config.js',
  'next.config.mjs',
  'next.config.ts',
  'tailwind.config.js',
  'tailwind.config.ts',
  'tailwind.config.mjs',
  'tailwind.config.cjs',
  'postcss.config.js',
  'postcss.config.mjs',
  'postcss.config.cjs',
  '.gitignore',
  '.env',
  '.env.local',
  '.env.example',
  '.eslintrc.json',
  '.eslintrc.js',
  'eslint.config.js',
  'eslint.config.mjs',
  '.prettierrc',
  'readme.md',
  'dockerfile',
  'docker-compose.yml',
]);

/**
 * Database schema filenames exempt from explicit module ownership.
 */
const EXEMPT_SCHEMA_FILES = new Set([
  'prisma/schema.prisma',
  'schema.prisma',
]);

/**
 * Top-level documentation filenames exempt from module ownership and Coder generation.
 */
const EXEMPT_DOC_FILES = new Set([
  'readme.md',
  'license',
]);

/**
 * Classifies a workspace file path into its {@link ArchitectureFileClass} based on
 * exact filename allowlists, schema/static directories, and Next.js/HTML framework conventions.
 *
 * @param filePath - Relative or `./`-prefixed project file path.
 * @returns The determined file class.
 */
export function classifyArchitectureFile(filePath: string): ArchitectureFileClass {
  const clean = filePath.replace(/\\/g, '/').replace(/^\.\//, '').trim();
  const lower = clean.toLowerCase();
  const fileName = lower.split('/').pop() || '';

  if (
    EXEMPT_CONFIG_FILES.has(lower) ||
    EXEMPT_CONFIG_FILES.has(fileName) ||
    /^config\/[^/]+\.(?:json|ya?ml|toml|ini|env.*)$/i.test(clean)
  ) {
    return 'config';
  }

  if (
    EXEMPT_SCHEMA_FILES.has(lower) ||
    EXEMPT_SCHEMA_FILES.has(fileName) ||
    /^prisma\/migrations\//i.test(clean) ||
    /^prisma\/seed\.(ts|js)$/i.test(clean) ||
    /^drizzle\//i.test(clean) ||
    /\.sql$/i.test(clean)
  ) {
    return 'schema';
  }

  if (EXEMPT_DOC_FILES.has(lower) || EXEMPT_DOC_FILES.has(fileName)) {
    return 'documentation';
  }

  if (
    /^public\//.test(clean) ||
    /\.(ico|png|jpg|jpeg|svg|gif|webp|woff|woff2|ttf|eot)$/i.test(clean)
  ) {
    return 'static-asset';
  }

  if (
    /(^|\/)(page|layout|route|loading|error|not-found)\.(tsx|ts|js|jsx)$/i.test(clean) ||
    /(^|\/)index\.html$/i.test(clean)
  ) {
    return 'framework';
  }

  return 'implementation';
}

/**
 * Returns whether a file must be assigned to an owning module in `architecture.md`.
 * Only `'implementation'` and `'framework'` files require explicit module ownership.
 *
 * @param filePath - Project file path to evaluate.
 * @returns `true` if module ownership is required.
 */
export function requiresModuleOwnership(filePath: string): boolean {
  const fileClass = classifyArchitectureFile(filePath);
  switch (fileClass) {
    case 'implementation':
    case 'framework':
      return true;
    case 'static-asset':
    case 'config':
    case 'schema':
    case 'documentation':
      return false;
  }
}

/**
 * Returns whether a file is eligible to be synthesized by the `Coder` stage.
 * Documentation files (`README.md`, `LICENSE`) are excluded.
 *
 * @param filePath - Project file path to evaluate.
 * @returns `true` if the `Coder` stage may generate or update this file.
 */
export function isCoderGeneratedFile(filePath: string): boolean {
  const fileClass = classifyArchitectureFile(filePath);
  return (
    fileClass === 'implementation' ||
    fileClass === 'framework' ||
    fileClass === 'static-asset' ||
    fileClass === 'config' ||
    fileClass === 'schema'
  );
}
