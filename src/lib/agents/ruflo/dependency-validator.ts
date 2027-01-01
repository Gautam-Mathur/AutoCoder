/**
 * @fileoverview AST-based NPM package dependency extractor and validator.
 * Scans virtual workspace JS/TS files for external module imports/requires and
 * checks them against `package.json` `dependencies` and `devDependencies`.
 */

import { builtinModules } from 'node:module';
import ts from 'typescript';

/** Result of comparing workspace-imported external packages against `package.json`. */
export interface DependencyValidationResult {
  /** True when every imported non-builtin package is declared in `package.json`. */
  valid: boolean;
  /** External NPM package roots imported across VFS source files. */
  usedPackages: string[];
  /** Package names declared in `dependencies` or `devDependencies`. */
  declaredPackages: string[];
  /** Used packages absent from `package.json`. */
  missingPackages: string[];
  /** Declared packages not observed in imports (excluding framework baseline packages). */
  unusedPackages: string[];
  /** Non-fatal parser or configuration warnings (e.g., invalid `package.json`). */
  warnings: string[];
}

/** Normalized set of Node.js built-in module names (both subpath and root forms). */
const NODE_BUILTINS = new Set<string>([
  ...builtinModules.map((m) => m.replace(/^node:/, '')),
  ...builtinModules.map((m) => m.replace(/^node:/, '').split('/')[0]),
  'sys',
]);

/**
 * Extracts external NPM package names imported across all VFS code files using the TypeScript AST.
 *
 * @param vfsFiles - Map of relative workspace file paths to source contents.
 * @returns Deduplicated array of external NPM package names (preserving `@scope/pkg` root format).
 */
export function collectExternalDependencies(vfsFiles: Record<string, string>): string[] {
  const packages = new Set<string>();

  /** Type guard restricting module specifiers to static string or untagged template literals. */
  const isStringLikeSpecifier = (
    node: ts.Node | undefined
  ): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral =>
    Boolean(node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)));

  for (const [filename, content] of Object.entries(vfsFiles)) {
    const extension = filename.toLowerCase().split('.').pop();
    if (!['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs'].includes(extension || '') || !content) {
      continue;
    }

    // Match ScriptKind to extension so JSX/TSX syntax parses cleanly without false errors
    const scriptKind =
      extension === 'tsx'
        ? ts.ScriptKind.TSX
        : extension === 'jsx'
        ? ts.ScriptKind.JSX
        : extension === 'js' || extension === 'mjs' || extension === 'cjs'
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;

    const sourceFile = ts.createSourceFile(
      filename,
      content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind
    );

    /** Normalizes an import specifier to its NPM package root and records it if external. */
    const addSpecifier = (specifier: string) => {
      // Skip relative paths, root-absolute paths, tsconfig path aliases, and package subpath imports (#)
      if (
        !specifier ||
        specifier.startsWith('.') ||
        specifier.startsWith('/') ||
        specifier.startsWith('@/') ||
        specifier.startsWith('~/') ||
        specifier.startsWith('#')
      ) {
        return;
      }

      if (specifier.startsWith('node:')) {
        return;
      }

      const withoutNodePrefix = specifier.replace(/^node:/, '');
      const builtinRoot = withoutNodePrefix.split('/')[0];
      if (NODE_BUILTINS.has(withoutNodePrefix) || NODE_BUILTINS.has(builtinRoot)) {
        return;
      }

      // Extract either "@scope/name" or unscoped "name" from deep subpath imports
      const parts = specifier.split('/');
      const packageName = specifier.startsWith('@')
        ? parts.length >= 2
          ? `${parts[0]}/${parts[1]}`
          : specifier
        : parts[0];

      if (packageName) {
        packages.add(packageName);
      }
    };

    /** Recursively walks the AST to collect static imports, re-exports, `import =`, `require()`, and `import()`. */
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && isStringLikeSpecifier(node.moduleSpecifier)) {
        addSpecifier(node.moduleSpecifier.text);
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier &&
        isStringLikeSpecifier(node.moduleSpecifier)
      ) {
        addSpecifier(node.moduleSpecifier.text);
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        isStringLikeSpecifier(node.moduleReference.expression)
      ) {
        addSpecifier(node.moduleReference.expression.text);
      } else if (ts.isCallExpression(node) && node.arguments.length === 1) {
        const argument = node.arguments[0];
        if (!isStringLikeSpecifier(argument)) {
          ts.forEachChild(node, visit);
          return;
        }

        const isRequire =
          ts.isIdentifier(node.expression) && node.expression.text === 'require';
        const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;

        if (isRequire || isDynamicImport) {
          addSpecifier(argument.text);
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  return Array.from(packages);
}

/**
 * Validates that all imported NPM packages exist in package.json dependencies.
 *
 * @param vfsFiles - Map of virtual workspace file paths to file contents.
 * @param packageJsonContent - Raw `package.json` string to inspect for declared dependencies.
 * @returns Validation summary listing used, declared, missing, and unused packages.
 */
export function validatePackageDependencies(
  vfsFiles: Record<string, string>,
  packageJsonContent: string
): DependencyValidationResult {
  const usedPackages = collectExternalDependencies(vfsFiles);
  const declaredPackages: string[] = [];
  const warnings: string[] = [];

  if (packageJsonContent) {
    try {
      const pkg = JSON.parse(packageJsonContent);
      const deps = pkg.dependencies || {};
      const devDeps = pkg.devDependencies || {};
      Object.keys(deps).forEach(d => declaredPackages.push(d));
      Object.keys(devDeps).forEach(d => {
        if (!declaredPackages.includes(d)) declaredPackages.push(d);
      });
    } catch (e) {
      warnings.push('Failed to parse package.json content.');
    }
  }

  const declaredSet = new Set(declaredPackages);
  const missingPackages = usedPackages.filter(pkg => !declaredSet.has(pkg));
  const usedSet = new Set(usedPackages);
  // Exclude core framework baseline packages from unused-package noise
  const unusedPackages = declaredPackages.filter(pkg => !usedSet.has(pkg) && !['react', 'react-dom', 'next', 'typescript'].includes(pkg));

  return {
    valid: missingPackages.length === 0,
    usedPackages,
    declaredPackages,
    missingPackages,
    unusedPackages,
    warnings,
  };
}
