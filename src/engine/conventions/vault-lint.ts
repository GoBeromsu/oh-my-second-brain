/**
 * Vault-level Layer 1 CONTRACT enforcement — checker lane only.
 *
 * Wraps the existing per-note validators (src/conventions/validate.ts and
 * src/conventions/frontmatter.ts) and adds three new checks to produce a
 * unified five-check lint surface:
 *
 *   (1) allowlist    — no rogue keys outside the concept's declared fields
 *   (2) required     — required fields must be present and non-empty
 *   (3) type         — values must match the declared FieldType
 *   (4) enum         — string fields with enum constraint must use a listed value
 *   (5) routing-law  — agent-authored notes must carry `created_by` and live
 *                      in an agent-writable taxonomy zone
 *
 * DEFAULT MODE: report-only. The vault is NEVER mutated unless
 * `autofixEnabled: true` is passed (human-gate flag).
 *
 * NEVER throws. Notes that cannot be parsed are silently skipped.
 */

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { Concept, Ontology } from "../../ontology/types.js";
import { validateFrontmatter } from "../../conventions/validate.js";
import { parseNote } from "../../conventions/frontmatter.js";

// ── Public types ──────────────────────────────────────────────────────────────

/** One of the five check layers. */
export type VaultLintRule =
  | "allowlist"
  | "required"
  | "type"
  | "enum"
  | "routing-law";

/** A single contract violation on a note. */
export interface VaultLintViolation {
  /** Vault-relative path, e.g. `references/clean-code.md`. */
  notePath: string;
  /** The frontmatter key that caused the violation. */
  field: string;
  /** Which check fired. */
  rule: VaultLintRule;
  /** Human-readable explanation. */
  message: string;
}

/** Result of a full vault scan. */
export interface VaultLintReport {
  violations: VaultLintViolation[];
  /** How many markdown notes with frontmatter were evaluated. */
  scannedNotes: number;
  /** How many markdown notes were skipped because they matched an exclude glob. */
  excludedNotes: number;
  /** Convenience flag: true when violations is empty. */
  clean: boolean;
}

/**
 * Options controlling the vault-lint run.
 *
 * ROUTING-LAW GUARD: autofix is off by default and MUST remain so.
 * Set `autofixEnabled: true` ONLY after an explicit human confirmation gate.
 */
export interface VaultLintOptions {
  /**
   * Human-gate flag. Never set programmatically — only pass true after the
   * user has explicitly approved vault mutations in the calling UI/CLI.
   * Default: false (report-only).
   */
  autofixEnabled?: boolean;
  /** Restrict the scan to a single top-level vault folder (CLI/MCP `--folder`). */
  folder?: string;
  /**
   * Additional exempt glob patterns, merged with DEFAULT_EXCLUDE_GLOBS and
   * the vault-declared `ontology.taxonomy.exclude`.
   */
  excludeGlobs?: readonly string[];
}

// ── Internals ─────────────────────────────────────────────────────────────────

const SKIP_DIRS = new Set([
  ".oms",
  ".obsidian",
  ".trash",
  ".git",
  ".claude",
  "_archive",
  "node_modules",
]);

/**
 * Default audit exemptions — deliberately not violations of anyone's
 * contract: build artifacts, self-documenting templates, and skill files
 * that intentionally carry no frontmatter.
 */
export const DEFAULT_EXCLUDE_GLOBS: readonly string[] = [
  "25. Digital Garden/.deploy-staging/**",
  "**/*.template.md",
  "**/SKILL.md",
  ".obsidian/**",
  ".trash/**",
  ".oms/**",
  "_attachments/**",
];

/** Convert a `*`/`**` glob into an anchored RegExp. `**` matches across `/`, `*` does not. */
function globToRegExp(glob: string): RegExp {
  const GLOBSTAR = "\u0000";
  const withPlaceholder = glob.replace(/\*\*/g, GLOBSTAR);
  const escaped = withPlaceholder.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const withStar = escaped.replace(/\*/g, "[^/]*");
  const pattern = withStar.split(GLOBSTAR).join(".*");
  return new RegExp(`^${pattern}$`);
}

function matchesAnyGlob(notePath: string, globs: readonly string[]): boolean {
  return globs.some((glob) => globToRegExp(glob).test(notePath));
}

/** Merge the built-in defaults with vault-declared and caller-supplied exclude globs. */
export function resolveExcludeGlobs(
  ontology: Ontology,
  extra: readonly string[] = [],
): string[] {
  return [...DEFAULT_EXCLUDE_GLOBS, ...(ontology.taxonomy.exclude ?? []), ...extra];
}

async function* walkMarkdown(
  dir: string,
  base: string,
): AsyncGenerator<string> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* walkMarkdown(full, base);
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      yield path.relative(base, full).replace(/\\/g, "/");
    }
  }
}

/**
 * Derive the set of agent-writable folders from the loaded ontology.
 *
 * A folder is agent-writable when the taxonomy explicitly declares
 * `agentWritable: true` on its binding — the flag is sourced from the
 * vault's Vault Routing Guideline SSOT, not inferred from whether the bound
 * concept happens to declare fields (a concept can be fully specified for a
 * user-only, curated folder too).
 */
export function agentWritableFolders(ontology: Ontology): Set<string> {
  const zones = new Set<string>();
  for (const [folder, binding] of Object.entries(ontology.taxonomy.folders)) {
    if (binding.agentWritable === true) zones.add(folder);
  }
  return zones;
}

/**
 * Derive the set of folders where the ROUTING LAW is enforced as a hard,
 * per-note requirement (missing `created_by` = violation).
 *
 * This is a strict subset of `agentWritableFolders()`: per the SSOT (R5),
 * `created_by` — not folder membership — is the real provenance signal, and
 * several agent-writable zones (e.g. `00. Inbox`, `15. Work`, `50. AI`)
 * knowingly allow user notes to coexist without `created_by`. Enforcing the
 * check there would false-positive on legitimate user notes. Only folders
 * the SSOT marks agent-EXCLUSIVE, or whose own governance text mandates
 * `created_by` for every author, should set `routingLawStrict: true`.
 */
export function routingLawStrictFolders(ontology: Ontology): Set<string> {
  const zones = new Set<string>();
  for (const [folder, binding] of Object.entries(ontology.taxonomy.folders)) {
    if (binding.agentWritable === true && binding.routingLawStrict === true) {
      zones.add(folder);
    }
  }
  return zones;
}

// ── Per-note check functions ──────────────────────────────────────────────────

/** (1) No key outside the concept's declared field list. */
function checkAllowlist(
  frontmatter: Record<string, unknown>,
  concept: Concept,
  notePath: string,
): VaultLintViolation[] {
  const declared = new Set(concept.fields.map((f) => f.name));
  const violations: VaultLintViolation[] = [];
  for (const key of Object.keys(frontmatter)) {
    if (!declared.has(key)) {
      violations.push({
        notePath,
        field: key,
        rule: "allowlist",
        message:
          `Undeclared key "${key}" is not in the allowlist for concept` +
          ` "${concept.concept}". Declared keys: [${[...declared].join(", ")}].`,
      });
    }
  }
  return violations;
}

/** (4) String fields that carry an enum constraint must use a listed value. */
function checkEnum(
  frontmatter: Record<string, unknown>,
  concept: Concept,
  notePath: string,
): VaultLintViolation[] {
  const violations: VaultLintViolation[] = [];
  for (const field of concept.fields) {
    if (!field.enum || field.enum.length === 0) continue;
    const value = frontmatter[field.name];
    if (value === undefined || value === null) continue; // required check handles missing
    if (typeof value !== "string") continue; // type check handles wrong type
    if (!field.enum.includes(value)) {
      violations.push({
        notePath,
        field: field.name,
        rule: "enum",
        message:
          `Field "${field.name}" value "${value}" is not one of` +
          ` [${field.enum.map((e) => `"${e}"`).join(", ")}].`,
      });
    }
  }
  return violations;
}

/**
 * (5) ROUTING LAW: notes in agent-writable zones must carry `created_by`.
 *
 * This ensures every note that an agent deposits in a structured zone is
 * traceable. A note outside agent zones is not subject to this rule.
 */
function checkRoutingLaw(
  frontmatter: Record<string, unknown>,
  notePath: string,
  agentZones: Set<string>,
): VaultLintViolation[] {
  const folder = notePath.split("/")[0] ?? "";
  if (!agentZones.has(folder)) return [];

  const createdBy = frontmatter["created_by"];
  const missing =
    createdBy === undefined ||
    createdBy === null ||
    (typeof createdBy === "string" && createdBy.trim() === "");

  if (!missing) return [];

  return [
    {
      notePath,
      field: "created_by",
      rule: "routing-law",
      message:
        `Note in agent-writable zone "${folder}" must carry "created_by"` +
        ` to satisfy the ROUTING LAW (agent-authored notes are traceable).`,
    },
  ];
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Run all five lint checks against a single note's frontmatter.
 *
 * Pure function — never reads or writes files. Suitable for unit testing
 * with inline fixtures.
 *
 * @param frontmatter  Parsed frontmatter object.
 * @param notePath     Vault-relative path (used in violation messages + routing-law zone detection).
 * @param concept      The resolved concept for this note.
 * @param agentZones   Set of folder names considered agent-writable (from taxonomy).
 */
export function lintNoteFrontmatter(
  frontmatter: Record<string, unknown>,
  notePath: string,
  concept: Concept,
  agentZones: Set<string>,
): VaultLintViolation[] {
  const violations: VaultLintViolation[] = [];

  // (1) Allowlist
  violations.push(...checkAllowlist(frontmatter, concept, notePath));

  // (2) Required + (3) Type — delegate to existing field-level validator
  const valResult = validateFrontmatter(frontmatter, concept);
  for (const v of valResult.violations) {
    violations.push({
      notePath,
      field: v.field,
      rule: v.rule as "required" | "type",
      message: v.message,
    });
  }

  // (4) Enum
  violations.push(...checkEnum(frontmatter, concept, notePath));

  // (5) Routing law
  violations.push(...checkRoutingLaw(frontmatter, notePath, agentZones));

  return violations;
}

/**
 * Walk a vault directory, resolve each note to its taxonomy concept, and run
 * all five lint checks. Returns a VaultLintReport.
 *
 * Report-only by default. Autofix is a no-op unless `autofixEnabled: true`
 * is explicitly passed — that flag must only be set after an explicit human
 * confirmation gate in the calling layer.
 *
 * Notes without frontmatter, or whose top-level folder is not in the
 * taxonomy, are silently skipped (not their CONTRACT to satisfy).
 */
export async function lintVault(
  vaultRoot: string,
  ontology: Ontology,
  options: VaultLintOptions = {},
): Promise<VaultLintReport> {
  // ROUTING-LAW GUARD — autofix reserved for future human-gated implementation.
  // This block intentionally does nothing: the flag is read so callers cannot
  // accidentally assume silence == autofix applied.
  if (options.autofixEnabled) {
    // Autofix is not implemented. Set the flag only after the human-gate
    // protocol for M5 vault mutations is fully specified and approved.
  }

  // Routing-law fires only in agent-EXCLUSIVE zones (see routingLawStrictFolders
  // docstring) — broader agent-writable zones are advisory to avoid
  // false-positiving on coexisting user notes without `created_by`.
  const agentZones = routingLawStrictFolders(ontology);
  const excludeGlobs = resolveExcludeGlobs(ontology, options.excludeGlobs ?? []);
  const violations: VaultLintViolation[] = [];
  let scannedNotes = 0;
  let excludedNotes = 0;

  const walkRoot = options.folder ? path.join(vaultRoot, options.folder) : vaultRoot;

  for await (const notePath of walkMarkdown(walkRoot, vaultRoot)) {
    if (matchesAnyGlob(notePath, excludeGlobs)) {
      excludedNotes++;
      continue;
    }

    let raw: string;
    try {
      raw = await readFile(path.join(vaultRoot, notePath), "utf-8");
    } catch {
      continue;
    }

    const { frontmatter, hasFrontmatter } = parseNote(raw);
    if (!hasFrontmatter) continue;

    // Resolve concept via top-level folder (taxonomy shortest-path)
    const folder = notePath.split("/")[0] ?? "";
    const binding = ontology.taxonomy.folders[folder];
    if (binding === undefined || binding.concept === null) continue;

    const conceptNames = Array.isArray(binding.concept)
      ? binding.concept
      : [binding.concept];
    const conceptName = conceptNames[0];
    if (!conceptName) continue;

    const concept = ontology.concepts.get(conceptName);
    if (!concept) continue;

    scannedNotes++;
    violations.push(
      ...lintNoteFrontmatter(frontmatter, notePath, concept, agentZones),
    );
  }

  return { violations, scannedNotes, excludedNotes, clean: violations.length === 0 };
}
