/**
 * @file Authoritative parser for `architecture.md` artifacts.
 * Extracts structured sections, folder tree files, `Project Files` inventory,
 * module ownership declarations, dependency graphs, and canonical entry points.
 */
import {
  classifyArchitectureFile,
  requiresModuleOwnership,
  ArchitectureFileClass,
  ArchitectureFilePolicy,
} from './architecture-file-policy';

/**
 * Structured representation of a single module block parsed from `### Modules`.
 */
export interface ParsedArchitectureModule {
  name: string;
  responsibility: string;
  ownedFiles: string[];
  dependsOn: string[];
  supportsFeatures: string[];
  inputs?: string[];
  outputs?: string[];
  responsibleAgent?: string;
  isLogicalModule?: boolean;
  hasResponsibilityField?: boolean;
  hasOwnedFilesField?: boolean;
  rawOwnedFilesText?: string;
  startLine: number;
  endLine: number;
}

/**
 * Full intermediate parse result for `architecture.md`, including raw section text,
 * ownership index, module dependency graph, and parser diagnostics.
 */
export interface ParsedArchitecture {
  sections: {
    techStack: string;
    projectFolderStructure: string;
    projectFiles: string;
    modules: ParsedArchitectureModule[];
    conventions: string;
  };
  treeFiles: string[];
  projectFiles: string[];
  filePolicies: ArchitectureFilePolicy[];
  ownership: Map<string, string[]>;
  moduleGraph: Map<string, { name: string; deps: string[] }>;
  parserErrors: string[];
  parserWarnings?: string[];
}

/**
 * Normalized file entry in {@link CanonicalArchitecture}.
 */
export interface CanonicalArchitectureFile {
  path: string;
  class: ArchitectureFileClass;
  ownerModule: string | null;
}

/**
 * Normalized architecture contract consumed by downstream stages and validators.
 */
export interface CanonicalArchitecture {
  files: CanonicalArchitectureFile[];
  modules: ParsedArchitectureModule[];
  moduleGraph: Map<string, { name: string; deps: string[] }>;
  entryPoints: {
    frontend: string | null;
    backend: string | null;
  };
}

/**
 * Ordered list of top-level `###` sections required in `architecture.md`.
 */
const REQUIRED_SECTIONS = [
  'Tech Stack',
  'Project Folder Structure',
  'Project Files',
  'Modules',
  'Conventions',
];

/** Matches module heading lines (`###`/`####`, bullet, numbered, or bolded module title). */
const MODULE_HEADER_RE = /^(?:#{2,4}\s+|[-*]\s+|\d+\.\s+)?(?:\*\*\s*([^*\r\n:]+?)\s*:?\*\*|#{4}\s+([^\r\n:]+?))\s*:?\s*$/;
/** Matches `- Responsibility:` or `- Purpose:` module fields (with optional bold/underline). */
const RESPONSIBILITY_RE = /^[-*]\s*(?:\*\*|__)?(?:Responsibility|Purpose)(?:\*\*|__)?\s*:\s*(.*)$/i;
/** Matches `- Owned Files:` module field declarations. */
const OWNED_FILES_RE = /^[-*]\s*(?:\*\*|__)?Owned\s+Files?(?:\*\*|__)?\s*:\s*(.*)$/i;
/** Matches `- Module Type:` or `- Logical Module:` declarations. */
const MODULE_TYPE_RE = /^[-*]\s*(?:\*\*|__)?(?:Module\s+Type|Logical\s+Module)(?:\*\*|__)?\s*:\s*(.*)$/i;
/** Matches `- Inputs:` module field declarations. */
const INPUTS_RE = /^[-*]\s*(?:\*\*|__)?Inputs?(?:\*\*|__)?\s*:\s*(.*)$/i;
/** Matches `- Outputs:` module field declarations. */
const OUTPUTS_RE = /^[-*]\s*(?:\*\*|__)?Outputs?(?:\*\*|__)?\s*:\s*(.*)$/i;
/** Matches `- Responsible Agent:` or `- Owner Agent:` metadata lines. */
const RESPONSIBLE_AGENT_RE = /^[-*]\s*(?:\*\*|__)?(?:Responsible\s+Agent|Owner\s+Agent)(?:\*\*|__)?\s*:\s*(.*)$/i;
/** Matches `- Depends On:` dependency list fields. */
const DEPENDS_ON_RE = /^[-*]\s*(?:\*\*|__)?Depends\s+On(?:\*\*|__)?\s*:\s*(.*)$/i;
/** Matches `- Supports Features:` feature mapping fields. */
const SUPPORTS_FEATURES_RE = /^[-*]\s*(?:\*\*|__)?Supports\s+Features?(?:\*\*|__)?\s*:\s*(.*)$/i;
/** Fallback matcher for arbitrary `Key: Value` bullet lines inside a module block. */
const UNKNOWN_FIELD_RE = /^[-*]\s*(?:\*\*|__)?([A-Za-z][A-Za-z0-9 _-]{1,40})(?:\*\*|__)?\s*:\s*(.*)$/;
/** Extra module metadata keys tolerated with a warning rather than a hard parser error. */
const BENIGN_EXTRA_MODULE_FIELD_RE =
  /^(?:Additional\s+Routes?|Routes?|API\s+Routes?|Endpoints?|Notes?|Security(?:\s+Notes?)?|Implementation\s+Notes?|Description|Summary|Constraints?)$/i;
/** Detects prose placeholders such as `[feature components]` or `...` segments instead of real file paths. */
const DIRECTORY_PLACEHOLDER_SEGMENT_RE = /\[[^\]]*\s+[^\]]*\]|(?:^|\/)\.\.\.(?:\/|$)/;

/**
 * Strips inline comments, markdown formatting, and leading `./` or `/` prefixes from an owned-file token.
 *
 * @param token - Raw file path token from `Owned Files`.
 * @returns Cleaned relative POSIX-style file path.
 */
function cleanOwnedFileToken(token: string): string {
  return token
    .trim()
    .replace(/\s+#.*$/, '')
    .replace(/[*`'"]/g, '')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .replace(/\\/g, '/')
    .trim();
}

/**
 * Single authoritative module-section parser shared across parseArchitecture,
 * parseArchitectureModules, validators, and self-healer.
 * Supports plain or bold markdown labels and inline CSV or multi-line bulleted lists.
 */
export function parseArchitectureModulesSection(architectureContent: string): {
  modules: ParsedArchitectureModule[];
  errors: string[];
  warnings: string[];
} {
  const lines = architectureContent.replace(/\r\n/g, '\n').split('\n');
  const modules: ParsedArchitectureModule[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];

  const modulesHeadingIdx = lines.findIndex((l) => /^###\s*Modules\s*$/i.test(l.trim()));
  if (modulesHeadingIdx === -1) {
    return {
      modules: [],
      errors: ['Architecture Parser Error: Missing "### Modules" section.'],
      warnings: [],
    };
  }

  const endIdx = lines.findIndex(
    (l, idx) => idx > modulesHeadingIdx && /^###\s+[A-Za-z]/.test(l.trim())
  );
  const stopLine = endIdx === -1 ? lines.length : endIdx;

  let current: ParsedArchitectureModule | null = null;
  let activeListField: 'ownedFiles' | 'dependsOn' | 'supportsFeatures' | null = null;

  const finishCurrent = (endLine: number) => {
    if (!current) return;
    current.endLine = endLine;

    if (!current.responsibility.trim()) {
      errors.push(`Architecture Parser Error: Module "${current.name}" (line ${current.startLine}) is missing "- Responsibility:".`);
    }

    // Section 7.1: Explicit logical non-file-owning modules are valid without placeholder files
    if (current.ownedFiles.length === 0 && !current.isLogicalModule) {
      errors.push(`Architecture Parser Error: Module "${current.name}" (line ${current.startLine}) has no "- Owned Files:" entries.`);
    }

    modules.push(current);
    current = null;
    activeListField = null;
  };

  for (let index = modulesHeadingIdx + 1; index < stopLine; index++) {
    const rawLine = lines[index];
    const line = rawLine.trim();
    if (!line) continue;

    // Check known module fields FIRST so bolded fields like `- **Owned Files**: ...` never match module headers
    if (current) {
      const respMatch = line.match(RESPONSIBILITY_RE);
      if (respMatch) {
        current.hasResponsibilityField = true;
        current.responsibility = respMatch[1].trim();
        activeListField = null;
        continue;
      }

      const ownedMatch = line.match(OWNED_FILES_RE);
      if (ownedMatch) {
        current.hasOwnedFilesField = true;
        const rawFiles = ownedMatch[1].trim();
        current.rawOwnedFilesText = rawFiles;
        activeListField = 'ownedFiles';
        if (/logical\s*(?:non[- ]file[- ]owning)?\s*module|no\s+files\s*\(\s*logical/i.test(rawFiles)) {
          current.isLogicalModule = true;
        } else if (rawFiles && !/^none\b/i.test(rawFiles)) {
          const items = rawFiles.split(/[,;]/).map(cleanOwnedFileToken).filter(Boolean);
          current.ownedFiles.push(...items);
        }
        continue;
      }

      const modTypeMatch = line.match(MODULE_TYPE_RE);
      if (modTypeMatch) {
        activeListField = null;
        if (/^(?:logical|true|yes|non[- ]file[- ]owning)\b/i.test(modTypeMatch[1].trim())) {
          current.isLogicalModule = true;
        }
        continue;
      }

      const inputsMatch = line.match(INPUTS_RE);
      if (inputsMatch) {
        activeListField = null;
        current.inputs = inputsMatch[1].split(/[,;]/).map((s) => s.trim()).filter(Boolean);
        continue;
      }

      const outputsMatch = line.match(OUTPUTS_RE);
      if (outputsMatch) {
        activeListField = null;
        current.outputs = outputsMatch[1].split(/[,;]/).map((s) => s.trim()).filter(Boolean);
        continue;
      }

      const respAgentMatch = line.match(RESPONSIBLE_AGENT_RE);
      if (respAgentMatch) {
        activeListField = null;
        current.responsibleAgent = respAgentMatch[1].trim();
        continue;
      }

      const depMatch = line.match(DEPENDS_ON_RE);
      if (depMatch) {
        const rawDeps = depMatch[1].trim();
        activeListField = 'dependsOn';
        const cleanedVal = rawDeps.replace(/\s*\(.*?\)\s*/g, '').trim();
        if (cleanedVal && !/^none\b/i.test(cleanedVal)) {
          const deps = cleanedVal
            .split(/[,;]/)
            .map((d) => d.replace(/\s*\(.*?\)\s*/g, '').trim().replace(/[*`'"]/g, ''))
            .filter(Boolean);
          current.dependsOn.push(...deps);
        }
        continue;
      }

      const featMatch = line.match(SUPPORTS_FEATURES_RE);
      if (featMatch) {
        const rawFeats = featMatch[1].trim();
        activeListField = 'supportsFeatures';
        const cleanedVal = rawFeats.replace(/\s*\(.*?\)\s*/g, '').trim();
        if (cleanedVal && !/^none\b/i.test(cleanedVal)) {
          const feats = cleanedVal
            .split(/[,;]/)
            .map((f) => f.replace(/\s*\(.*?\)\s*/g, '').trim().replace(/[*`'"]/g, ''))
            .filter(Boolean);
          current.supportsFeatures.push(...feats);
        }
        continue;
      }
    }

    const moduleMatch = line.match(MODULE_HEADER_RE);
    if (moduleMatch) {
      finishCurrent(index);
      const name = (moduleMatch[1] || moduleMatch[2] || '').trim();

      if (!name || name.includes(':')) {
        errors.push(`Architecture Parser Error: Invalid module name "${name}".`);
        continue;
      }

      current = {
        name,
        responsibility: '',
        ownedFiles: [],
        dependsOn: [],
        supportsFeatures: [],
        hasResponsibilityField: false,
        hasOwnedFilesField: false,
        startLine: index + 1,
        endLine: index + 1,
      };
      activeListField = null;
      continue;
    }

    if (!current) {
      errors.push(`Architecture Parser Error: Unexpected content in "### Modules" at line ${index + 1}: "${line}"`);
      continue;
    }

    // Indented continuation sub-bullets under `- Owned Files:` / `- Depends On:` / `- Supports Features:`
    if (activeListField && /^\s{2,}(?:[-*]\s+|\S)/.test(rawLine)) {
      const itemRaw = line.replace(/^[-*]\s+/, '').trim();
      if (itemRaw && !/^none\b/i.test(itemRaw)) {
        if (activeListField === 'ownedFiles') {
          const items = itemRaw
            .split(/[,;]/)
            .map(cleanOwnedFileToken)
            .filter((p) => Boolean(p) && !DIRECTORY_PLACEHOLDER_SEGMENT_RE.test(p));
          current.ownedFiles.push(...items);
        } else if (activeListField === 'dependsOn') {
          const deps = itemRaw
            .split(/[,;]/)
            .map((d) => d.replace(/\s*\(.*?\)\s*/g, '').trim().replace(/[*`'"]/g, ''))
            .filter(Boolean);
          current.dependsOn.push(...deps);
        } else if (activeListField === 'supportsFeatures') {
          const feats = itemRaw
            .split(/[,;]/)
            .map((f) => f.replace(/\s*\(.*?\)\s*/g, '').trim().replace(/[*`'"]/g, ''))
            .filter(Boolean);
          current.supportsFeatures.push(...feats);
        }
      }
      continue;
    }

    const unknownFieldMatch = line.match(UNKNOWN_FIELD_RE);
    if (unknownFieldMatch) {
      activeListField = null;
      const rawKey = unknownFieldMatch[1].trim();
      if (BENIGN_EXTRA_MODULE_FIELD_RE.test(rawKey)) {
        warnings.push(`Architecture Parser Warning: Ignored non-canonical module metadata field "${rawKey}".`);
      } else {
        errors.push(`Architecture Parser Error: Unknown module field "${rawKey}".`);
      }
      continue;
    }

    if (activeListField && /^[-*]\s+/.test(line)) {
      const itemRaw = line.replace(/^[-*]\s+/, '').trim();
      if (itemRaw && !/^none\b/i.test(itemRaw)) {
        if (activeListField === 'ownedFiles') {
          const items = itemRaw
            .split(/[,;]/)
            .map(cleanOwnedFileToken)
            .filter((p) => Boolean(p) && !DIRECTORY_PLACEHOLDER_SEGMENT_RE.test(p));
          current.ownedFiles.push(...items);
        } else if (activeListField === 'dependsOn') {
          const deps = itemRaw
            .split(/[,;]/)
            .map((d) => d.replace(/\s*\(.*?\)\s*/g, '').trim().replace(/[*`'"]/g, ''))
            .filter(Boolean);
          current.dependsOn.push(...deps);
        } else if (activeListField === 'supportsFeatures') {
          const feats = itemRaw
            .split(/[,;]/)
            .map((f) => f.replace(/\s*\(.*?\)\s*/g, '').trim().replace(/[*`'"]/g, ''))
            .filter(Boolean);
          current.supportsFeatures.push(...feats);
        }
      }
      continue;
    }

    if (line.startsWith('-')) {
      const fieldName = line.replace(/^-/, '').split(':')[0].trim();
      if (BENIGN_EXTRA_MODULE_FIELD_RE.test(fieldName)) {
        warnings.push(`Architecture Parser Warning: Ignored non-canonical module metadata field "${fieldName}".`);
      } else {
        errors.push(`Architecture Parser Error: Unknown module field "${fieldName}".`);
      }
    }
  }

  finishCurrent(stopLine);

  const seenModules = new Set<string>();
  for (const m of modules) {
    const key = m.name.toLowerCase();
    if (seenModules.has(key)) {
      errors.push(`Architecture Parser Error: Duplicate module declaration "${m.name}".`);
    }
    seenModules.add(key);
  }

  return { modules, errors, warnings };
}

/**
 * Parses a full `architecture.md` document, validating required singleton sections,
 * section ordering, folder-tree vs `Project Files` parity, and module ownership/dependencies.
 *
 * @param architectureContent - Raw markdown text of `architecture.md`.
 * @returns Parsed sections, normalized file lists, ownership map, module graph, and parser errors/warnings.
 */
export function parseArchitecture(architectureContent: string): ParsedArchitecture {
  const parserErrors: string[] = [];

  const emptyResult = (): ParsedArchitecture => ({
    sections: { techStack: '', projectFolderStructure: '', projectFiles: '', modules: [], conventions: '' },
    treeFiles: [],
    projectFiles: [],
    filePolicies: [],
    ownership: new Map(),
    moduleGraph: new Map(),
    parserErrors,
  });

  if (!architectureContent || !architectureContent.trim()) {
    parserErrors.push('Architecture Contract Error: architecture.md is empty.');
    return emptyResult();
  }

  // 1. Singleton section validation
  const sectionCounts = new Map<string, number>();
  for (const s of REQUIRED_SECTIONS) {
    sectionCounts.set(s, 0);
  }

  const lines = architectureContent.replace(/\r\n/g, '\n').split('\n');
  const sectionIndices: { name: string; lineIndex: number }[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('###')) {
      for (const sectionName of REQUIRED_SECTIONS) {
        const regex = new RegExp(`^###\\s*${sectionName.replace(/\s+/g, '\\s+')}\\s*$`, 'i');
        if (regex.test(line)) {
          const currentCount = sectionCounts.get(sectionName) || 0;
          sectionCounts.set(sectionName, currentCount + 1);
          if (currentCount >= 1) {
            parserErrors.push(`Architecture Parser Error: Duplicate "### ${sectionName}" section.`);
          } else {
            sectionIndices.push({ name: sectionName, lineIndex: i });
          }
        }
      }
    }
  }

  for (const [sectionName, count] of sectionCounts.entries()) {
    if (count === 0) {
      parserErrors.push(`Architecture Contract Error: Missing required "### ${sectionName}" section.`);
    }
  }

  if (parserErrors.length > 0) {
    return emptyResult();
  }

  // Verify section order
  for (let i = 0; i < sectionIndices.length - 1; i++) {
    const expectedIdx = REQUIRED_SECTIONS.indexOf(sectionIndices[i].name);
    const nextExpectedIdx = REQUIRED_SECTIONS.indexOf(sectionIndices[i + 1].name);
    if (nextExpectedIdx < expectedIdx) {
      parserErrors.push(
        `Architecture Contract Error: Sections out of order ("${sectionIndices[i].name}" appeared before "${sectionIndices[i + 1].name}").`
      );
    }
  }

  // Extract raw section text
  const extractSectionText = (name: string): string => {
    const idx = sectionIndices.find((s) => s.name === name);
    if (!idx) return '';
    const startLine = idx.lineIndex + 1;
    const nextSec = sectionIndices.find((s) => s.lineIndex > idx.lineIndex);
    const endLine = nextSec ? nextSec.lineIndex : lines.length;
    return lines.slice(startLine, endLine).join('\n').trim();
  };

  const techStackText = extractSectionText('Tech Stack');
  const treeText = extractSectionText('Project Folder Structure');
  const projectFilesText = extractSectionText('Project Files');
  const modulesText = extractSectionText('Modules');
  const conventionsText = extractSectionText('Conventions');

  // 2. Parse Project Folder Structure Tree
  const treeLines = treeText
    .split('\n')
    .filter((l) => {
      const t = l.trim();
      return (
        t &&
        !t.startsWith('```') &&
        !t.startsWith('~~~') &&
        !t.startsWith('###') &&
        !t.startsWith('Format:') &&
        !t.startsWith('Rules') &&
        !t.startsWith('-')
      );
    });

  const treeFiles: string[] = [];
  const parserWarnings: string[] = [];
  const pathStack: { depth: number; path: string }[] = [];

  for (const line of treeLines) {
    const cleanName = line
      .replace(/^[\s│\|├└─\+\-\\]+/, '')
      .replace(/[*`'"]/g, '')
      .trim();

    if (!cleanName || cleanName.toLowerCase() === 'project-root/' || cleanName === '.') continue;

    const nameStartCol = line.indexOf(cleanName);
    const isDir = cleanName.endsWith('/');
    const nameWithoutSlash = cleanName.replace(/\/$/, '');

    // Pop directory stack entries whose indentation column is >= the current node so siblings/uncles resolve accurately
    while (pathStack.length > 0 && pathStack[pathStack.length - 1].depth >= nameStartCol) {
      pathStack.pop();
    }

    const parentPath = pathStack.length > 0 ? pathStack[pathStack.length - 1].path : '';
    const fullPath = parentPath ? `${parentPath}/${nameWithoutSlash}` : nameWithoutSlash;

    if (isDir) {
      pathStack.push({ depth: nameStartCol, path: fullPath });
    } else if (DIRECTORY_PLACEHOLDER_SEGMENT_RE.test(fullPath)) {
      parserWarnings.push(`Architecture Parser Warning: Ignored bracketed folder placeholder "${fullPath}" in Project Folder Structure.`);
      continue;
    } else {
      treeFiles.push(fullPath);
    }
  }

  if (treeFiles.length === 0) {
    parserErrors.push('Architecture Contract Error: Project Folder Structure contains no files.');
  }

  // 2b. Parse canonical Project Files inventory (machine-readable) and compare with the tree
  const projectFiles: string[] = [];
  for (const rawLine of projectFilesText.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('```') || trimmed.startsWith('~~~')) continue;
    const entry = trimmed
      .replace(/^[-*]\s*/, '')
      .replace(/\s+#.*$/, '')
      .replace(/\s+\(.*\)$/, '')
      .replace(/[*`'"]/g, '')
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .trim();
    if (DIRECTORY_PLACEHOLDER_SEGMENT_RE.test(entry)) {
      parserWarnings.push(`Architecture Parser Warning: Ignored bracketed folder placeholder "${entry}" in Project Files.`);
      continue;
    }
    if (!entry || /\s/.test(entry)) {
      parserErrors.push(`Architecture Contract Error: Invalid Project Files entry "${trimmed}". Each line must be exactly one file path.`);
      continue;
    }
    projectFiles.push(entry);
  }

  if (projectFiles.length === 0) {
    parserErrors.push('Architecture Contract Error: Project Files inventory contains no files.');
  } else {
    const seenProjectFiles = new Set<string>();
    for (const f of projectFiles) {
      if (seenProjectFiles.has(f.toLowerCase())) {
        parserErrors.push(`Architecture Contract Error: Project Files inventory lists duplicate file "${f}".`);
      }
      seenProjectFiles.add(f.toLowerCase());
    }
    const treeFileSet = new Set(treeFiles.map((f) => f.toLowerCase()));
    for (const f of treeFiles) {
      if (!seenProjectFiles.has(f.toLowerCase())) {
        parserErrors.push(`Architecture Contract Error: Project Files inventory is missing tree file "${f}".`);
      }
    }
    for (const f of projectFiles) {
      if (!treeFileSet.has(f.toLowerCase())) {
        parserErrors.push(`Architecture Contract Error: Project Files inventory lists file "${f}" which is absent from Project Folder Structure.`);
      }
    }
  }

  // 3. Parse Modules via single authoritative parseArchitectureModulesSection helper
  const moduleResult = parseArchitectureModulesSection(architectureContent);
  const parsedModules = moduleResult.modules;
  parserErrors.push(...moduleResult.errors);
  parserWarnings.push(...moduleResult.warnings);

  // Build ownership map and module graph
  const ownership = new Map<string, string[]>();
  const moduleGraph = new Map<string, { name: string; deps: string[] }>();

  for (const m of parsedModules) {
    moduleGraph.set(m.name.toLowerCase(), { name: m.name, deps: m.dependsOn });

    for (const rawFile of m.ownedFiles) {
      const cleanF = rawFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (!cleanF) continue;
      const owners = ownership.get(cleanF) || [];
      owners.push(m.name);
      ownership.set(cleanF, owners);
    }
  }

  // Classify file policies for tree files
  const filePolicies: ArchitectureFilePolicy[] = treeFiles.map((tf) => ({
    path: tf,
    class: classifyArchitectureFile(tf),
    requiresModuleOwnership: requiresModuleOwnership(tf),
  }));

  return {
    sections: {
      techStack: techStackText,
      projectFolderStructure: treeText,
      projectFiles: projectFilesText,
      modules: parsedModules,
      conventions: conventionsText,
    },
    treeFiles,
    projectFiles,
    filePolicies,
    ownership,
    moduleGraph,
    parserErrors,
    parserWarnings,
  };
}

/**
 * Extracts either the `Frontend Entry Point` or `Backend Entry Point` path from `### Tech Stack`.
 *
 * @param techStack - Raw text of the `### Tech Stack` section.
 * @param label - Which entry point field to read (`'Frontend'` or `'Backend'`).
 * @returns Cleaned entry point path, or `null` when absent or explicitly `None`/`N/A`.
 */
function extractEntryPoint(techStack: string, label: 'Frontend' | 'Backend'): string | null {
  const match = techStack.match(new RegExp(`${label} Entry Point(?:\\*\\*)?\\s*:\\s*(?:\\*\\*)?\\s*([^\\n]+)`, 'i'));
  if (!match) return null;
  const cleaned = match[1].replace(/[*`'"]/g, '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  if (!cleaned || /^(none|n\/a|na|-)$/i.test(cleaned)) return null;
  return cleaned;
}

/**
 * Builds the single normalized architecture object that every downstream
 * consumer (Blueprinter, Coder authorization, System/Designer topology checks,
 * Final Gate, workspace-manifest validation) must use instead of re-parsing architecture.md.
 */
export function buildCanonicalArchitecture(parsed: ParsedArchitecture): CanonicalArchitecture {
  const files: CanonicalArchitectureFile[] = parsed.treeFiles.map((path) => {
    const owners = parsed.ownership.get(path.toLowerCase()) || [];
    return {
      path,
      class: classifyArchitectureFile(path),
      ownerModule: owners.length > 0 ? owners[0] : null,
    };
  });

  return {
    files,
    modules: parsed.sections.modules,
    moduleGraph: parsed.moduleGraph,
    entryPoints: {
      frontend: extractEntryPoint(parsed.sections.techStack, 'Frontend'),
      backend: extractEntryPoint(parsed.sections.techStack, 'Backend'),
    },
  };
}

/**
 * Convenience wrapper that parses `architecture.md` and converts it into a {@link CanonicalArchitecture}
 * if no parser errors were encountered.
 *
 * @param architectureContent - Raw markdown text of `architecture.md`.
 * @returns Canonical architecture object (or `null` on failure) alongside parser error messages.
 */
export function parseCanonicalArchitecture(
  architectureContent: string
): { architecture: CanonicalArchitecture | null; errors: string[] } {
  const parsed = parseArchitecture(architectureContent);
  if (parsed.parserErrors.length > 0) {
    return { architecture: null, errors: parsed.parserErrors };
  }
  return { architecture: buildCanonicalArchitecture(parsed), errors: [] };
}
