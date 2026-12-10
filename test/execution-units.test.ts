import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { runTypecheck } from "../src/gates.js";
import { buildImpact, collectGaps } from "../src/evidence.js";
import { typescriptSolutionProjects } from "../src/typescript-solution.js";
import { withInputBudget } from "../src/input-budget.js";
import { describe, expect, it } from "vitest";
import { configuredToolUnits, testExecutionUnits } from "../src/execution-units.js";
import { rustPlugin } from "../src/plugins/rust.js";
import type { PluginContext } from "../src/plugins/types.js";
import { emptyDetectedTools } from "../src/types.js";

function crateContext(crate: string, cwd = "/fixture"): PluginContext {
  const contents: Record<string, string> = {
    "Cargo.toml": `[workspace]\nmembers = ["${crate}"]\n`,
    [`${crate}/Cargo.toml`]: '[package]\nname = "fixture"\nversion = "0.1.0"\n',
    [`${crate}/tests/value.rs`]: '#[test]\nfn value() { assert_eq!(2 + 2, 4); }\n',
  };
  return { cwd, existing: new Set(Object.keys(contents)), readFile: (file) => contents[file] ?? null };
}

describe("execution identities", () => {
  it("distinguishes the same crate-relative target in separate projects", () => {
    const context = crateContext("src");
    const root = testExecutionUnits(["src/tests/value.rs"], [rustPlugin], context);
    const project = testExecutionUnits(["src/tests/value.rs"], [rustPlugin], context, { project: "foo" });
    expect(root[0]?.id).not.toBe(project[0]?.id);
    expect(root[0]?.scope).toEqual(["crate:src"]);
    expect(project[0]?.scope).toEqual(["crate:src"]);
  });

  it("keeps legal colon paths distinct from project identity fields", () => {
    const root = testExecutionUnits(["src:project:foo/tests/value.rs"], [rustPlugin], crateContext("src:project:foo"));
    const project = testExecutionUnits(["src/tests/value.rs"], [rustPlugin], crateContext("src"), { project: "foo" });
    expect(new Set([root[0]?.id, project[0]?.id]).size).toBe(2);
    expect(root[0]?.scope).toEqual(["crate:src:project:foo"]);
    expect(root[0]?.id).toMatch(/^tests:v1:[a-f0-9]{64}$/);
    expect(project[0]?.id).toMatch(/^tests:v1:[a-f0-9]{64}$/);
  });

  it("keeps identity independent of the checkout location", () => {
    const first = testExecutionUnits(["src/tests/value.rs"], [rustPlugin], crateContext("src", "/one"));
    const second = testExecutionUnits(["src/tests/value.rs"], [rustPlugin], crateContext("src", "/two"));
    expect(first[0]?.id).toBe(second[0]?.id);
  });

  it("retains readable tool data while giving project units distinct identities", () => {
    const tools = { ...emptyDetectedTools(), typescript: true, tscBin: "/bin/tsc" };
    const root = configuredToolUnits("/one", "typecheck", tools);
    const project = configuredToolUnits("/one/foo", "typecheck", tools, true, { path: "foo", policy: { mode: "required" } });
    expect(root[0]?.id).not.toBe(project[0]?.id);
    expect(root[0]?.id).toMatch(/^typecheck:v1:[a-f0-9]{64}$/);
    expect(project[0]).toMatchObject({ name: "tsc", command: "/bin/tsc", scope: ["foo"], policy: { project: "foo", mode: "required" } });
  });
});

it("checks referenced TypeScript projects with their installed compiler without emitting into a clean tree", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "patchprove-ts-references-"));
  try {
    const tools = { ...emptyDetectedTools(), typescript: true, tscBin: createRequire(import.meta.url).resolve("typescript/bin/tsc") };
    const write = (name: string, body: string) => writeFileSync(path.join(dir, name), body);
    mkdirSync(path.join(dir, "lib"));
    mkdirSync(path.join(dir, "app"));
    write("tsconfig.json", '{ /* solution */ "files": [], "references": [{ "path": "./app" },], }');
    const compilerOptions = { composite: true, types: [], outDir: "./dist", moduleResolution: "node", skipLibCheck: true, disableSourceOfProjectReferenceRedirect: true };
    write("lib/tsconfig.json", JSON.stringify({ compilerOptions, files: ["index.ts"] }));
    write("app/tsconfig.json", JSON.stringify({ compilerOptions, files: ["index.ts"], references: [{ path: "../lib/tsconfig.json" }] }));
    write("lib/index.ts", "export const value = 2;");
    write("app/index.ts", "import { value } from '../lib'; export const result: number = value;");
    write("other.ts", "export type Other = string;");
    const check = (changed: string[]) => runTypecheck(dir, tools, true, undefined,
      configuredToolUnits(dir, "typecheck", tools, true, undefined, changed));
    const healthy = await check(["app/index.ts", "lib/index.ts"]);
    expect(healthy.status, healthy.detail).toBe("passed");
    expect(healthy.records?.[0]?.scope).toEqual(["tsconfig.json", "app/tsconfig.json", "lib/tsconfig.json", "app/index.ts", "lib/index.ts"]);
    const orphan = await check(["other.ts"]);
    expect(orphan.status).toBe("skipped");
    expect(orphan.reason).toContain("other.ts");
    expect(orphan.records?.[0]?.scope).not.toContain("other.ts");
    write("lib/index.ts", "// @ts-nocheck\nexport const value: number = 'unexamined';");
    const unchecked = await check(["lib/index.ts"]);
    expect(unchecked.status, unchecked.detail).toBe("skipped");
    expect(unchecked.reason).toContain("lib/index.ts");
    write("lib/index.ts", 'export const value = "invalid";');
    const failed = await check(["lib/index.ts"]);
    expect(failed.status).toBe("failed");
    expect(failed.detail).toContain("TS2322");
    expect(readdirSync(path.join(dir, "lib")).sort()).toEqual(["index.ts", "tsconfig.json"]);
    expect(readdirSync(path.join(dir, "app")).sort()).toEqual(["index.ts", "tsconfig.json"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

it("keeps missing and cyclic references unverified and ignores references in an unrelated project", () => {
  const root = mkdtempSync(path.join(tmpdir(), "patchprove-ts-workspace-"));
  const project = path.join(root, "packages", "app");
  try {
    mkdirSync(project, { recursive: true });
    writeFileSync(path.join(root, "tsconfig.json"), '{"references":[{"path":"./unrelated"}]}');
    writeFileSync(path.join(project, "tsconfig.json"), '{"references":[{"path":"."}]}');
    const read = () => typescriptSolutionProjects(project, "packages/app", root);
    expect(read().unavailable).toContain("Circular");
    writeFileSync(path.join(project, "tsconfig.json"), '{"references":[{"path":"../missing"}]}');
    const unit = configuredToolUnits(project, "typecheck", { ...emptyDetectedTools(), typescript: true, tscBin: "/bin/tsc" },
      true, { path: "packages/app", policy: { mode: "required" }, repositoryRoot: root })[0]!;
    expect(unit.command).toBeNull();
    expect(unit.reason).toContain("../missing/tsconfig.json");
    expect(unit.scope).toContain("packages/missing/tsconfig.json");
    mkdirSync(path.join(root, "packages", "lib"));
    writeFileSync(path.join(root, "packages", "lib", "tsconfig.json"), '{}');
    writeFileSync(path.join(project, "tsconfig.json"), '{"references":[{"path":"../lib"},{"path":"../lib/tsconfig.json"}]}');
    expect(read()).toEqual({ configs: ["tsconfig.json", "../lib/tsconfig.json"] });
    expect(() => withInputBudget({ limits: { maxGraphEdges: 1 } }, read)).toThrow(/maxGraphEdges/);
    expect(() => withInputBudget({ limits: { maxJsonBytes: 16 } }, read)).toThrow(/maxJsonBytes/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("credits standalone TypeScript files only when the compiler checks them", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "patchprove-ts-standalone-"));
  try {
    const tools = { ...emptyDetectedTools(), typescript: true, tscBin: createRequire(import.meta.url).resolve("typescript/bin/tsc") };
    writeFileSync(path.join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { types: [], incremental: true, skipLibCheck: true }, files: ["included.ts"] }));
    writeFileSync(path.join(dir, "included.ts"), 'export { value } from "./dependency";');
    writeFileSync(path.join(dir, "dependency.ts"), "export const value: number = 1;");
    writeFileSync(path.join(dir, "orphan.ts"), 'export const value: number = "invalid";');
    const changed = ["dependency.ts", "orphan.ts"];
    const units = configuredToolUnits(dir, "typecheck", tools, true, undefined, changed);
    const result = await runTypecheck(dir, tools, true, undefined, units);
    expect(result.status, result.detail).toBe("skipped");
    expect(result.records?.[0]).toMatchObject({ status: "passed", scope: ["tsconfig.json", "dependency.ts"] });
    expect(result.records?.[1]).toMatchObject({ status: "skipped", scope: ["orphan.ts"] });
    expect(collectGaps(buildImpact([], new Set()), [result], tools)).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: "tool-missing" })]));
    expect(readdirSync(dir).sort()).toEqual(["dependency.ts", "included.ts", "orphan.ts", "tsconfig.json"]);
    expect(configuredToolUnits(dir, "typecheck", tools)[0]).toMatchObject({ command: tools.tscBin, args: ["--noEmit"] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 40_000);
