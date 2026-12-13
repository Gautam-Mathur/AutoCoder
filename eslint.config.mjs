import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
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
