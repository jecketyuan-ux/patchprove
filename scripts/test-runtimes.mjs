#!/usr/bin/env node
import { validationIdentity } from "./validation-identity.mjs";
import { javaFixtureAssertions } from "./runtime-assertions.mjs";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand, whichSync } from "../dist/exec.js";
import { runGradleTests } from "../dist/gradle-classpath.js";
import { collectedTestCount, runAffectedTests } from "../dist/gates.js";
import { builtinPlugins } from "../dist/plugins/index.js";
import { emptyDetectedTools } from "../dist/types.js";
import { detectTools } from "../dist/detect.js";
import { withMachineReportArchive } from "../dist/report-archive.js";
import { createHash } from "node:crypto";
import { retainRuntimeFailure, runtimeReportState } from "./runtime-failure-retention.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = path.join(root, "test/fixtures/runtimes");
const manifest = JSON.parse(await readFile(path.join(fixtures, "manifest.json"), "utf8"));
const requested = process.argv.find((arg) => arg.startsWith("--engine="))?.slice(9);
const required = process.argv.includes("--require");
const engines = requested ? requested.split(",") : ["node", "python", "go", "cargo", "maven", "gradle"];
for (const engine of engines) assert(manifest.cases.some((item) => item.engine === engine), `Unknown engine ${engine}`);
const probes = {
  node: { command: process.execPath, args: [path.join(root, "node_modules/vitest/vitest.mjs"), "--version"], pattern: /vitest\/\d/ },
  python: { command: whichSync("python") ?? whichSync("python3"), args: ["-m", "pytest", "--version"], pattern: /pytest \d/ },
  go: { command: whichSync("go"), args: ["version"], pattern: /^go version go\d/m },
  cargo: { command: whichSync("cargo"), args: ["--version"], pattern: /^cargo \d/m },
  maven: { command: whichSync("mvn"), args: ["--version"], pattern: /Apache Maven \d/ },
  gradle: { command: whichSync("gradle"), args: ["--version"], pattern: /^Gradle \d/m },
};
const report = { identity: validationIdentity(import.meta.url), schemaVersion: 1, generatedAt: new Date().toISOString(), node: process.version, platform: process.platform, toolchains: {}, cases: [], limitations: ["Minimal local fixtures exercise execution and collection behavior; they do not measure real-world mapping accuracy.", "Durations include local build/tool caches and are not speedup measurements."] };
const retainedRoot = `${path.resolve(process.env.PATCHPROVE_RUNTIME_REPORT ?? path.join(os.tmpdir(), "patchprove-runtime-report.json"))}.data`;
let failures = 0;
async function filesIn(dir, prefix = "") {
  const files = [];
  for (const item of await readdir(dir, { withFileTypes: true })) {
    if (["node_modules", "target", "build", ".gradle", "__pycache__", ".pytest_cache"].includes(item.name)) continue;
    const rel = prefix + item.name;
    if (item.isDirectory()) files.push(...await filesIn(path.join(dir, item.name), rel + "/")); else files.push(rel);
  }
  return files;
}
async function javaReportFiles(dir) {
  const files = [];
  async function walk(current) {
    for (const item of await readdir(current, { withFileTypes: true })) {
      const file = path.join(current, item.name);
      if (item.isDirectory() && ![".git", ".gradle", "node_modules"].includes(item.name)) await walk(file);
      if (item.isFile() && /^TEST-.*\.xml$/.test(item.name)) files.push(file);
    }
  }
  await walk(dir); return files;
}
async function javaTestCount(dir) {
  let count = 0;
  for (const file of await javaReportFiles(dir)) {
    const match = /<testsuite\b[^>]*\btests="(\d+)"/.exec(await readFile(file, "utf8"));
    if (match) count += Number(match[1]);
  }
  return count;
}
for (const engine of engines) {
  const probe = probes[engine];
  const version = probe.command ? await runCommand(probe.command, probe.args, { cwd: root, timeoutMs: 15000 }) : null;
  const versionOutput = `${version?.stdout ?? ""}\n${version?.stderr ?? ""}`.replace(/\x1b\[[0-9;]*m/g, "");
  const available = version?.exitCode === 0 && probe.pattern.test(versionOutput);
  const versionLine = versionOutput.split("\n").find((line) => probe.pattern.test(line))?.trim();
  report.toolchains[engine] = { available, command: probe.command, version: available ? versionLine : null, reason: available ? null : "Missing toolchain or version identity did not match",
    probe: { args: probe.args, exitCode: version?.exitCode ?? null, stdout: version?.stdout.slice(0, 8192) ?? "", stderr: version?.stderr.slice(0, 8192) ?? "", timedOut: version?.timedOut ?? false, outputHash: version?.outputHash ?? null } };
  if (!available) {
    console.log(`SKIP ${engine}: missing toolchain or version identity did not match${required ? " (required: failure)" : ""}`);
    console.log(`PROBE ${engine}: ${JSON.stringify(report.toolchains[engine].probe)}`);
    if (required) failures++;
  }
  for (const item of manifest.cases.filter((entry) => entry.engine === engine)) {
    if (!available && item.scenario !== "missing") { report.cases.push({ id: item.id, outcome: "skipped", reason: report.toolchains[engine].reason }); continue; }
    // Maven compares selected project paths against canonical reactor basedirs.
    // Windows temp directories may use 8.3 aliases such as RUNNER~1.
    const requestedCwd = await mkdtemp(path.join(os.tmpdir(), "patchprove-runtime-测试 space-"));
    const dir = realpathSync.native(requestedCwd);
    let selectedRun = null, fullResult = null, phase = "setup", priorReports = new Map();
    try {
      await cp(path.join(fixtures, item.path), dir, { recursive: true });
      if (engine === "node" && item.scenario !== "missing") await symlink(path.join(root, "node_modules"), path.join(dir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
      let tools = emptyDetectedTools();
      if (item.scenario === "missing") {
        const savedPath = process.env.PATH;
        try { process.env.PATH = ""; tools = detectTools(dir); }
        finally { if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath; }
      }
      let plugins = builtinPlugins;
      if (item.scenario !== "missing") {
        const field = { node: "vitest", python: "pytest", go: "go", cargo: "cargo", maven: "maven", gradle: "gradle" }[engine];
        tools[field] = true; tools[field + "Bin"] = probe.command;
        const versionName = { node: "vitest", python: "pytest", go: "go", cargo: "cargo", maven: "mvn", gradle: "gradle" }[engine];
        tools.versions = { [versionName]: versionOutput.trim().split("\n").find((line) => probe.pattern.test(line)) ?? versionOutput.trim() };
        // Run the installed JS entry with Node directly on every OS; no shell/.cmd inference.
        if (engine === "node") plugins = builtinPlugins.map((plugin) => plugin.id !== "javascript" ? plugin : { ...plugin, testCommand: (_cwd, tests) => ({ name: "affected tests (vitest)", command: process.execPath, args: [path.join(root, "node_modules/vitest/vitest.mjs"), "run", ...tests] }) });
      }
      const files = await filesIn(dir);
      const context = { cwd: dir, existing: new Set(files) };
      phase = "selected";
      if (["maven", "gradle"].includes(engine)) priorReports = await runtimeReportState(dir);
      selectedRun = await withMachineReportArchive(path.join(retainedRoot, item.id, "selected"),
        () => runAffectedTests(dir, tools, item.tests, true, plugins, context, { timeoutMs: 180000, maxOutputBytes: 2 * 1024 * 1024 }));
      const selected = selectedRun.result;
      assert.equal(selected.status, item.expected, `${item.id}: ${selected.reason}\n${selected.detail ?? ""}`);
      const selectedCount = ["maven", "gradle"].includes(engine) ? await javaTestCount(dir) : selected.records?.reduce((sum, record) => sum + (record.collectedTests ?? 0), 0);
      const javaAssertions = ["maven", "gradle"].includes(engine) ? javaFixtureAssertions(await Promise.all((await javaReportFiles(dir)).map((file) => readFile(file)))) : undefined;
      if (javaAssertions) assert.equal(javaAssertions.infrastructureErrors, 0, `${item.id}: class-loading/runner errors are not fixture assertion failures`);
      if (item.scenario === "failure" && javaAssertions) assert(javaAssertions.assertionFailures > 0, `${item.id}: an actual JUnit assertion must fail`);
      if (["success", "failure", "multimodule"].includes(item.scenario)) {
        assert(selected.records?.some((record) => record.command), `${item.id}: expected a real executed command`);
        assert(selectedCount > 0, `${item.id}: no executed test was established; infrastructure failures do not prove a failing test\n${selected.detail ?? ""}`);
      }
      if (item.scenario === "zero") assert(selected.records?.some((record) => record.collectedTests === 0) || /no tests?|no test suite|zero tests|0 (?:items?|tests?)/i.test(`${selected.reason}\n${selected.detail ?? ""}`), `${item.id}: expected explicit zero-collection evidence\n${selected.detail ?? ""}`);
      let full = null;
      if (item.scenario !== "missing") {
        const fullArgs = {
          node: [path.join(root, "node_modules/vitest/vitest.mjs"), "run"], python: ["-m", "pytest"],
          go: ["test", "-json", "./..."], cargo: ["test", "--workspace"], maven: ["test", "--batch-mode"],
          gradle: ["cleanTest", "test", "--console=plain", "--no-daemon"],
        }[engine];
        if (["maven", "gradle"].includes(engine)) for (const file of await javaReportFiles(dir)) await rm(file);
        phase = "full";
        if (["maven", "gradle"].includes(engine)) priorReports = await runtimeReportState(dir);
        const runner = engine === "gradle" ? runGradleTests : runCommand;
        const raw = await runner(probe.command, fullArgs, { cwd: dir, timeoutMs: 180000, maxOutputBytes: 2 * 1024 * 1024 });
        fullResult = raw;
        assert(!raw.timedOut && !raw.aborted && !raw.truncated, `${item.id}: full-suite process/output incomplete`);
        const retained = path.join(retainedRoot, item.id, "full"); await mkdir(retained, { recursive: true, mode: 0o700 });
        const machineReports = [];
        for (const [name, bytes] of [["stdout.raw", raw.stdoutBytes ?? Buffer.from(raw.stdout)], ["stderr.raw", raw.stderrBytes ?? Buffer.from(raw.stderr)]]) {
          const destination = path.join(retained, name); await writeFile(destination, bytes, { mode: 0o600 });
          machineReports.push({ path: destination, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
        }
        if (["maven", "gradle"].includes(engine)) for (const file of await javaReportFiles(dir)) {
          const bytes = await readFile(file), destination = path.join(retained, path.relative(dir, file));
          await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 }); await writeFile(destination, bytes, { mode: 0o600 });
          machineReports.push({ path: destination, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
        }
        const count = ["maven", "gradle"].includes(engine) ? await javaTestCount(dir) : collectedTestCount(`${raw.stdout}\n${raw.stderr}`);
        const fullJavaAssertions = ["maven", "gradle"].includes(engine) ? javaFixtureAssertions(await Promise.all((await javaReportFiles(dir)).map((file) => readFile(file)))) : undefined;
        if (fullJavaAssertions) assert.equal(fullJavaAssertions.infrastructureErrors, 0, `${item.id}: full-suite infrastructure errors do not prove an assertion failure`);
        if (item.scenario === "failure" && fullJavaAssertions) assert(fullJavaAssertions.assertionFailures > 0, `${item.id}: full suite must fail an actual JUnit assertion`);
        // Gradle 9 explicitly rejects zero discovered tests where earlier versions
        // exited zero. Preserve that exit while classifying the same empty full
        // suite; arbitrary compile/class-loading failures do not match this case.
        const rejectedZeroCollection = engine === "gradle" && item.scenario === "zero" && count === 0 &&
          !raw.timedOut && !raw.aborted && /did not discover any tests to execute/.test(`${raw.stdout}\n${raw.stderr}`);
        const status = rejectedZeroCollection ? "skipped" : raw.exitCode !== 0 || raw.timedOut ? "failed" : count === 0 ? "skipped" : "passed";
        assert.equal(status, item.fullExpected ?? item.expected, `${item.id}: full-suite result differs\n${raw.stdout}\n${raw.stderr}`);
        if (["success", "failure", "multimodule"].includes(item.scenario)) assert(count > 0, `${item.id}: full suite did not establish executed tests\n${raw.stdout}\n${raw.stderr}`);
        full = { status, command: raw.command, args: raw.args ?? fullArgs, cwd: dir, exitCode: raw.exitCode, collectedTests: count ?? null, durationMs: raw.durationMs, outputHash: raw.outputHash, machineReports, ...(fullJavaAssertions ? { javaAssertions: fullJavaAssertions } : {}),
          ...(rejectedZeroCollection ? { reason: "Gradle explicitly rejected zero discovered tests; no assertion failure is claimed" } : {}) };
      }
      report.cases.push({ id: item.id, requestedCwd, executionCwd: dir, outcome: "passed", expected: item.expected, selected: { status: selected.status, collectedTests: selectedCount ?? null, durationMs: selected.durationMs, records: selected.records, reportArchive: selectedRun.archive, ...(javaAssertions ? { javaAssertions } : {}) }, full });
      console.log(`PASS ${item.id}: ${selected.status}`);
    } catch (error) {
      let failureDiagnostics = null, retentionError = null;
      try {
        const destination = path.join(retainedRoot, item.id, "failure-diagnostics");
        const index = await retainRuntimeFailure({ fixtureRoot: dir, destination, phase, selectedRun, fullResult, priorReports });
        failureDiagnostics = { ...index, pathBase: path.basename(retainedRoot), path: path.relative(retainedRoot, path.join(destination, index.path)).split(path.sep).join("/") };
      } catch (retentionFailure) { retentionError = String(retentionFailure); }
      failures++; report.cases.push({ id: item.id, requestedCwd, executionCwd: dir, outcome: "failed", reason: String(error),
        ...(selectedRun ? { selected: selectedRun.result, reportArchive: selectedRun.archive } : {}),
        failureDiagnostics, ...(retentionError ? { retentionError } : {}) }); console.error(`FAIL ${item.id}: ${error}`);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
}
if (engines.some((engine) => ["maven", "gradle"].includes(engine))) {
  const java = whichSync("java");
  if (java) {
    const version = await runCommand(java, ["-version"], { cwd: root, timeoutMs: 15000 });
    report.toolchains.java = { available: version.exitCode === 0, command: java, version: `${version.stdout}\n${version.stderr}`.split("\n").find((line) => /\bversion "[\d.]+"/.test(line))?.trim() ?? null };
  }
}
const reportPath = process.env.PATCHPROVE_RUNTIME_REPORT ?? path.join(os.tmpdir(), "patchprove-runtime-report.json");
await mkdir(path.dirname(reportPath), { recursive: true }); await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
console.log(`Runtime report: ${reportPath}`);
process.exitCode = failures ? 1 : 0;
