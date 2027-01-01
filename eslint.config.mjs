/**
 * @file eslint.config.mjs
 * @description ESLint flat configuration for the Next.js and TypeScript workspace,
 * extending Next.js Core Web Vitals and TypeScript rulesets while excluding build
 * outputs and runtime-generated project artifacts.
 */

import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

/**
 * Combined ESLint flat configuration array for Next.js Core Web Vitals,
 * TypeScript linting, and workspace-specific global ignore patterns.
 */
const eslintConfig = defineConfig([
  // Apply Next.js Core Web Vitals and TypeScript recommended lint rules.
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Runtime generated workspaces, memory indexes, scratch, and legacy artifacts:
    "projects/**",
    "agent-memory/**",
    "generated projects/**",
    "autocoder-project-*/**",
    "module/**",
    "scratch/**",
    "src/generated/**",
  ]),
]);

export default eslintConfig;
