import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { InputBudgetError, parseBoundedJson, readBoundedFile } from "./input-budget.js";
import { fileURLToPath } from "node:url";
import type { ImportGraph } from "./graph.js";
import { mapTestsFromGraph } from "./graph.js";
import { isTestFile, mapTestsForFile, testBasenameKey } from "./mapping.js";
import { canonicalPath, canonicalPathParent, normalizeRel, toPosix } from "./paths.js";
import { builtinPlugins, pluginForPath, type LanguagePlugin } from "./plugins/index.js";
import type { PluginContext } from "./plugins/types.js";
import type { MappingStrategy } from "./types.js";

export type CoverageOrigin = "istanbul" | "cobertura" | "map";

export interface CoverageIndex {
  origin: CoverageOrigin;
  file: string;
  sources: Set<string>;
  tests: Set<string>;
  sourceToTests: Map<string, string[]>;
  inputHash?: string;
  freshness?: "current" | "unknown" | "stale";
}

const COVERAGE_CANDIDATES = [
  "coverage/coverage-final.json",
  "coverage.xml",
  "coverage/coverage.xml",
  "coverage/cobertura-coverage.xml",
] as const;

function toRepoRel(filePath: string, root: string): string {
  let raw = filePath.trim();
  if (!raw) return "";
  if (raw.startsWith("file://")) {
    try {
      raw = fileURLToPath(raw);
    } catch {
      raw = raw.replace(/^file:\/\//, "");
    }
  }
  const posix = toPosix(path.isAbsolute(raw) ? canonicalPathParent(raw) : raw);
  const rootPosix = toPosix(canonicalPath(path.resolve(root))).replace(/\/$/, "");
  if (posix.startsWith(`${rootPosix}/`)) {
    return normalizeRel(posix.slice(rootPosix.length + 1));
  }
  if (posix === rootPosix) return "";
  return normalizeRel(posix);
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set([...values].map(normalizeRel).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b),
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isIstanbulEntry(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return "statementMap" in value || "s" in value || "fnMap" in value || "b" in value;
}

function addPath(
  rel: string,
  sources: Set<string>,
  tests: Set<string>,
): void {
  if (!rel) return;
  if (isTestFile(rel)) tests.add(rel);
  else sources.add(rel);
}

function parseSimpleMap(
  raw: Record<string, unknown>,
  root: string,
): CoverageIndex | null {
  const sourceToTests = new Map<string, string[]>();
  const sources = new Set<string>();
  const tests = new Set<string>();
  let entries = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (!isStringArray(value)) return null;
    const source = toRepoRel(key, root);
    if (!source) continue;
    const mapped = uniqueSorted(value.map((item) => toRepoRel(item, root)));
    sourceToTests.set(source, mapped);
    sources.add(source);
    for (const test of mapped) tests.add(test);
    entries += 1;
  }
  if (entries === 0) return null;
  return { origin: "map", file: "", sources, tests, sourceToTests };
}

function parseIstanbul(raw: Record<string, unknown>, root: string): CoverageIndex | null {
  const sources = new Set<string>();
  const tests = new Set<string>();
  const sourceToTests = new Map<string, string[]>();
  let entries = 0;

  for (const [key, value] of Object.entries(raw)) {
    if (isStringArray(value)) {
      const source = toRepoRel(key, root);
      if (!source) continue;
      const mapped = uniqueSorted(value.map((item) => toRepoRel(item, root)));
      sourceToTests.set(source, mapped);
      sources.add(source);
      for (const test of mapped) tests.add(test);
      entries += 1;
      continue;
    }
    if (!isIstanbulEntry(value) && !isPlainObject(value)) continue;
    const rec = isPlainObject(value) ? value : {};
    const rawPath = typeof rec.path === "string" ? rec.path : key;
    const rel = toRepoRel(rawPath, root);
    if (!rel) continue;
    addPath(rel, sources, tests);
    const extra =
      (isStringArray(rec.tests) && rec.tests) ||
      (isStringArray(rec.testFiles) && rec.testFiles) ||
      (isPlainObject(rec.meta) && isStringArray(rec.meta.tests) && rec.meta.tests) ||
      null;
    if (extra) {
      sourceToTests.set(
        rel,
        uniqueSorted(extra.map((item) => toRepoRel(item, root))),
      );
    }
    entries += 1;
  }

  if (entries === 0) return null;
  return { origin: "istanbul", file: "", sources, tests, sourceToTests };
}

function parseCoverageJson(text: string, root: string): CoverageIndex | null {
  let raw: unknown;
  try {
    raw = parseBoundedJson(text, "coverage JSON");
  } catch (error) {
    if (error instanceof InputBudgetError) throw error;
    return null;
  }
  if (!isPlainObject(raw)) return null;
  const body = isPlainObject(raw.result) ? raw.result : raw;
  if (!isPlainObject(body)) return null;
  if (Object.values(body).every((value) => isStringArray(value))) {
    return parseSimpleMap(body, root);
  }
  return parseIstanbul(body, root);
}

function parseCobertura(text: string, root: string): CoverageIndex | null {
  const sources = new Set<string>();
  const tests = new Set<string>();
  const re = /filename\s*=\s*["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  let entries = 0;
  while ((match = re.exec(text))) {
    const rel = toRepoRel(match[1] ?? "", root);
    if (!rel) continue;
    addPath(rel, sources, tests);
    entries += 1;
  }
  if (entries === 0) return null;
  return {
    origin: "cobertura",
    file: "",
    sources,
    tests,
    sourceToTests: new Map(),
  };
}

export function parseCoverageText(
  text: string,
  root: string,
  kind: "json" | "xml",
): CoverageIndex | null {
  const index = kind === "xml" ? parseCobertura(text, root) : parseCoverageJson(text, root);
  return index ? { ...index, inputHash: createHash("sha256").update(text).digest("hex"), freshness: "unknown" } : null;
}

export function loadCoverageMap(root: string): CoverageIndex | null {
  for (const rel of COVERAGE_CANDIDATES) {
    const full = path.join(root, rel);
    if (!existsSync(full)) continue;
    let text: string;
    try {
      text = readBoundedFile(full).toString("utf8");
    } catch (error) {
      if (error instanceof InputBudgetError) throw error;
      continue;
    }
    const kind = rel.endsWith(".xml") ? "xml" : "json";
    const index = parseCoverageText(text, root, kind);
    if (index && (index.sources.size > 0 || index.sourceToTests.size > 0)) {
      return { ...index, file: rel };
    }
  }
  return null;
}

function basenameMatches(testPath: string, sourceKey: string): boolean {
  return testBasenameKey(testPath) === sourceKey;
}

export function mapTestsFromCoverage(
  filePath: string,
  existingFiles: ReadonlySet<string>,
  coverage: CoverageIndex,
  plugins: readonly LanguagePlugin[] = builtinPlugins,
  ctx?: PluginContext,
): string[] {
  const source = normalizeRel(filePath);
  const existing = new Set([...existingFiles].map(normalizeRel));
  const explicit = coverage.sourceToTests.get(source);
  const explicitTests = (explicit ?? []).filter((t) => existing.has(t) && isTestFile(t, plugins, ctx));

  const fromNaming = mapTestsForFile(source, existing, plugins, ctx);
  const key = testBasenameKey(source);
  const pool =
    coverage.tests.size > 0
      ? [...coverage.tests]
      : [...existing].filter((p) => isTestFile(p, plugins, ctx));

  const sourcePlugin = pluginForPath(source, plugins);
  const fromCoverage = sourcePlugin && coverage.sources.has(source) ? pool.filter(
    (test) => existing.has(normalizeRel(test)) && pluginForPath(test, plugins) === sourcePlugin && isTestFile(test, plugins, ctx) && basenameMatches(test, key),
  ) : [];

  return uniqueSorted([...explicitTests, ...fromNaming, ...fromCoverage]);
}

export interface MappingEdge {
  source: string;
  test: string;
  via: MappingStrategy;
  precision: "heuristic" | "structural" | "historical";
  origin?: string;
  freshness?: "current" | "unknown" | "stale";
  inputHash?: string;
}

export function mapTestsForSource(
  filePath: string,
  existingFiles: ReadonlySet<string>,
  coverage: CoverageIndex | null,
  graph?: ImportGraph | null,
  plugins: readonly LanguagePlugin[] = builtinPlugins,
  ctx?: PluginContext,
): { tests: string[]; via: MappingStrategy; origins: MappingStrategy[]; evidence: MappingEdge[] } {
  const source = normalizeRel(filePath);
  const naming = mapTestsForFile(source, existingFiles, plugins, ctx);
  const namingHash = createHash("sha256").update(JSON.stringify([source, naming])).digest("hex");
  const fromGraph = mapTestsFromGraph(filePath, existingFiles, graph, plugins, ctx);
  const evidence: MappingEdge[] = naming.map((test) => ({ source, test, via: "naming", precision: "heuristic", origin: "filename", freshness: "current", inputHash: namingHash }));
  for (const test of fromGraph) {
    const origin = graph?.importers.get(source)?.includes(test) ? "import-graph" : `${pluginForPath(source, plugins)?.id ?? "plugin"}:package-tests`;
    evidence.push({ source, test, via: "graph", precision: "structural", origin, freshness: "current", inputHash: graph?.inputHash });
  }
  if (coverage) {
    const explicit = new Set(coverage.sourceToTests.get(source) ?? []);
    for (const test of mapTestsFromCoverage(source, existingFiles, coverage, plugins, ctx)) {
      if (!explicit.has(test) && naming.includes(test)) continue;
      evidence.push({
        source, test, via: "coverage",
        precision: explicit.has(test) ? "historical" : "heuristic",
        origin: `${coverage.origin}:${coverage.file || "inline"}${explicit.has(test) ? "" : ":basename"}`,
        freshness: coverage.freshness ?? "unknown",
        inputHash: coverage.inputHash,
      });
    }
  }
  const origins = [...new Set(evidence.map((edge) => edge.via))];
  const via: MappingStrategy = origins.includes("coverage") ? "coverage" : origins.includes("graph") ? "graph" : "naming";
  return { tests: uniqueSorted(evidence.map((edge) => edge.test)), via, origins, evidence };
}
