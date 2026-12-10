import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { analyze, analyzeWithoutArtifactOutputs } from "../src/run.js";
import * as commands from "../src/exec.js";

it("does not let report retention hide unrelated untracked source from verification", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "patchprove-report-input-"));
  const out = mkdtempSync(path.join(tmpdir(), "patchprove-report-output-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(path.join(cwd, "README.md"), "fixture\n");
    execFileSync("git", ["add", "README.md"], { cwd });
    mkdirSync(path.join(cwd, "new-source"));
    writeFileSync(path.join(cwd, "new-source", "value.js"), "export const value = 1;\n");
    const options = { cwd, out: path.join(out, "evidence.json"), json: true, format: "json" as const,
      disableGate: ["tests", "typecheck", "lint"] as Array<"tests" | "typecheck" | "lint"> };
    await expect(analyze({ ...options, reportsDir: "new-source" })).rejects.toThrow(/unrelated repository input/);
    const first = await analyze({ ...options, reportsDir: "machine-reports" });
    const second = await analyze({ ...options, reportsDir: "machine-reports" });
    expect(first.impact.changedFiles.some(file => file.path === "new-source/value.js")).toBe(true);
    expect(second.impact.changedFiles.some(file => file.path === "new-source/value.js")).toBe(true);
    expect(second.impact.changedFiles.some(file => file.path.startsWith("machine-reports/"))).toBe(false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

it("keeps a completed worker archive private when an archive-only request is cancelled before parent commit", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "patchprove-archive-cancel-"));
  const reports = path.join(cwd, "reports"), cancel = new AbortController();
  const runCommand = commands.runCommand;
  let sawPrivateManifest = false;
  let session = "";
  const command = vi.spyOn(commands, "runCommand").mockImplementation(async (executable, args, options) => {
    const result = await runCommand(executable, args, options);
    if (args[0]?.endsWith("analysis-worker.js") && result.exitCode === 0) {
      session = path.dirname(args[1]!);
      const spool = path.join(session, "retained-reports");
      sawPrivateManifest = readdirSync(spool).some(run => existsSync(path.join(spool, run, "manifest.json")));
      expect(existsSync(reports)).toBe(false);
      cancel.abort();
    }
    return result;
  });
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(path.join(cwd, "README.md"), "fixture\n");
    await expect(analyzeWithoutArtifactOutputs({ cwd, out: "unused.json", json: true, format: "json",
      reportsDir: "reports", signal: cancel.signal })).rejects.toThrow(/cancelled/);
    expect(sawPrivateManifest).toBe(true);
    expect(existsSync(session)).toBe(false);
    expect(existsSync(reports)).toBe(false);
    expect(existsSync(path.join(cwd, "unused.json"))).toBe(false);
  } finally {
    command.mockRestore();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30_000);

it("cleans a hard-stopped worker midway through private report creation", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "patchprove-archive-worker-"));
  const control = mkdtempSync(path.join(tmpdir(), "patchprove-archive-barrier-"));
  const ready = path.join(control, "ready"), preload = path.join(control, "slow-write.cjs");
  const reports = path.join(control, "reports"), cancel = new AbortController();
  writeFileSync(preload, [
    "const fs = require('node:fs'), path = require('node:path');",
    "const mkdir = fs.mkdirSync;",
    "fs.mkdirSync = function(file, ...args) {",
    "  const result = mkdir(file, ...args);",
    "  if (path.basename(path.dirname(file)) === 'retained-reports' && path.basename(file).startsWith('run-')) {",
    `    fs.writeFileSync(${JSON.stringify(ready)}, file);`,
    "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);",
    "  }",
    "  return result;",
    "};",
    "require('node:module').syncBuiltinESMExports();",
  ].join("\n"));
  const runCommand = commands.runCommand;
  const subprocess = vi.spyOn(commands, "runCommand").mockImplementation((executable, args, options) =>
    runCommand(executable, args[0]?.endsWith("analysis-worker.js") ? ["--require", preload, ...args] : args, options));
  try {
    execFileSync("git", ["init", "-q"], { cwd });
    writeFileSync(path.join(cwd, "README.md"), "fixture\n");
    const rejected = expect(analyzeWithoutArtifactOutputs({ cwd, out: "unused.json", json: true, format: "json",
      reportsDir: reports, signal: cancel.signal, timeoutMs: 30_000 })).rejects.toThrow(/cancelled/);
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 20_000 });
    expect(existsSync(reports)).toBe(false);
    cancel.abort();
    await rejected;
    const spool = path.dirname(readFileSync(ready, "utf8"));
    expect(existsSync(path.dirname(spool))).toBe(false);
    expect(existsSync(reports)).toBe(false);
  } finally {
    cancel.abort();
    subprocess.mockRestore();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(control, { recursive: true, force: true });
  }
}, 35_000);
