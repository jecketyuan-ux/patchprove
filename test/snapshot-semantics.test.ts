import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import * as execution from "../src/exec.js";
import * as gates from "../src/gates.js";
import { collectGitSnapshot } from "../src/git.js";
import { matchGlob } from "../src/glob.js";
import { withInputBudget } from "../src/input-budget.js";
import { analyzeInCurrentProcess } from "../src/run.js";
import { captureSnapshotIdentity, createExecutionSnapshot, readHistoricalInputs } from "../src/snapshot.js";

const roots: string[] = [];
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
}
function file(root: string, name: string, bytes: string) {
  mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  writeFileSync(path.join(root, name), bytes);
}
function repo(files: Record<string, string>) {
  const root = mkdtempSync(path.join(os.tmpdir(), "patchprove-semantics-"));
  roots.push(root);
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Snapshot Fixture");
  git(root, "config", "user.email", "fixture@example.invalid");
  git(root, "config", "core.autocrlf", "false");
  for (const [name, text] of Object.entries(files)) file(root, name, text);
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  return root;
}
function analyze(root: string, extra = {}) {
  return analyzeInCurrentProcess({ cwd: root, out: "evidence.json", receipt: false, json: true, format: "json", ...extra });
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

it("pins symbolic input refs in the caller's checkout for detached execution", async () => {
  const root = repo({ "README.md": "main\n" });
  const base = git(root, "rev-parse", "HEAD");
  git(root, "switch", "-c", "feature");
  file(root, "value.js", "export const value = 1;\n");
  git(root, "add", "."); git(root, "commit", "-m", "feature");
  const head = git(root, "rev-parse", "HEAD");
  git(root, "switch", "main");
  const symbolic = await analyze(root, { base: "HEAD", head: "feature" });
  expect(symbolic.range).toMatchObject({ base, head });
  expect(symbolic.impact.changedFiles.map(item => item.path)).toEqual(["value.js"]);
  expect(symbolic.snapshot?.consistent).toBe(true);
  expect(symbolic.verification?.status).toBe("incomplete");
});

it.skipIf(process.platform === "win32")("keeps literal POSIX backslashes distinct in mapping and exclusion", async () => {
  const literal = "lib\\item.js";
  const root = repo({ [literal]: "export const value = 0;\n", "lib/item.js": "export const value = 1;\n",
    "lib/item.test.js": "import {value} from './item.js';\n" });
  file(root, literal, "export const value = 2;\n");
  expect(matchGlob(literal, "lib")).toBe(false);
  expect(matchGlob(literal, "lib/*")).toBe(false);
  const evidence = await analyze(root);
  expect(evidence.impact.changedFiles.map(item => item.path)).toEqual([literal]);
  expect(evidence.impact.mappedTests.find(item => item.source === literal)?.tests ?? []).not.toContain("lib/item.test.js");
});

it("preserves a clean gitlink, binds its checkout commit and flags uncommitted child content", async () => {
  const child = repo({ "README.md": "child\n" });
  const root = repo({ "README.md": "parent\n" });
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", child, "deps/child");
  git(root, "commit", "-am", "submodule");
  const clean = await collectGitSnapshot(root, {});
  expect(clean.files).toEqual([]);
  expect(clean.identity).toMatchObject({ consistent: true, dirty: false });
  const execution = await createExecutionSnapshot(root, "HEAD");
  try {
    expect(await captureSnapshotIdentity(execution.root, { base: "HEAD", head: "HEAD" })).toMatchObject({ consistent: true, dirty: false });
  } finally { await execution.cleanup(); }
  const submodule = path.join(root, "deps/child");
  file(submodule, "README.md", "new child commit\n");
  git(submodule, "-c", "user.name=Child", "-c", "user.email=fixture@example.invalid", "commit", "-am", "child update");
  const moved = await collectGitSnapshot(root, {});
  expect(moved.files.map(item => item.path)).toEqual(["deps/child"]);
  expect(moved.files[0]?.patch).toContain(git(submodule, "rev-parse", "HEAD"));
  file(root, "deps/child/README.md", "local edit\n");
  expect(await captureSnapshotIdentity(root)).toMatchObject({ consistent: false, dirty: true });
  if (process.platform !== "win32") {
    rmSync(submodule, { recursive: true });
    symlinkSync(child, submodule, "dir");
    // Git itself rejects a submodule directory replaced by a symlink. Never follow it to attest a different checkout.
    expect(() => git(root, "status", "--porcelain", "--ignore-submodules=none")).toThrow();
    await expect(collectGitSnapshot(root, {})).rejects.toThrow(/submodule|symbolic link/i);
  }
});

it("preserves sparse index entries without claiming omitted files were available to run", async () => {
  const root = repo({ "app/main.js": "one\n", "other/file.js": "two\n" });
  git(root, "sparse-checkout", "set", "app");
  expect(existsSync(path.join(root, "other/file.js"))).toBe(false);
  const snapshot = await collectGitSnapshot(root, {});
  expect(snapshot.files).toEqual([]);
  expect(snapshot.trackedFiles).not.toContain("other/file.js");
  expect(snapshot.identity).toMatchObject({ consistent: true, dirty: false, tree: git(root, "rev-parse", "HEAD^{tree}") });
  const execution = await createExecutionSnapshot(root, "HEAD");
  try { expect(existsSync(path.join(execution.root, "other/file.js"))).toBe(true); }
  finally { await execution.cleanup(); }
  file(root, "app/main.js", "changed\n");
  expect(await captureSnapshotIdentity(root)).toMatchObject({ consistent: false, reason: expect.stringContaining("Sparse") });
});

it("uses the Git clean representation for diffs while binding the literal execution bytes", async () => {
  const root = repo({ ".gitattributes": "*.txt text eol=crlf\n", "value.txt": "first\r\nsecond\r\n" });
  const crlf = await collectGitSnapshot(root, {});
  expect(crlf.files).toEqual([]);
  expect(crlf.identity?.tree).toBe(git(root, "rev-parse", "HEAD^{tree}"));
  const execution = await createExecutionSnapshot(root, "HEAD");
  try {
    expect(readFileSync(path.join(execution.root, "value.txt"), "utf8")).toBe("first\r\nsecond\r\n");
    expect(await captureSnapshotIdentity(execution.root, { base: "HEAD", head: "HEAD" })).toMatchObject({ consistent: true });
  } finally { await execution.cleanup(); }
  file(root, "value.txt", "first\nsecond\n");
  const lf = await collectGitSnapshot(root, {});
  expect(lf.files).toEqual([]);
  expect(lf.identity?.tree).toBe(crlf.identity?.tree);
  expect(lf.identity?.contentHash).not.toBe(crlf.identity?.contentHash);
});

it("batches historical blobs by identity, respects input budgets and preserves byte frames", async () => {
  const root = repo({ "one.js": "😃\n\0", "two.js": "😃\n\0", "docs.md": "unused" });
  writeFileSync(path.join(root, "binary.js"), Buffer.from([0xff, 0, 10, 0x80]));
  git(root, "add", "binary.js"); git(root, "commit", "-m", "binary frame");
  const commit = git(root, "rev-parse", "HEAD");
  const historical = await readHistoricalInputs(root, commit, name => name.endsWith(".js"));
  expect([...historical.files].sort()).toEqual(["binary.js", "docs.md", "one.js", "two.js"]);
  expect(historical.contents).toEqual(new Map([["binary.js", "�\0\n�"], ["one.js", "😃\n\0"], ["two.js", "😃\n\0"]]));
  await expect(withInputBudget({ limits: { maxFileBytes: 3 } },
    () => readHistoricalInputs(root, commit, () => true))).rejects.toThrow(/maxFileBytes/);
});


it("refuses undecodable Git index path bytes before producing aliased evidence", async () => {
  const root = repo({ "plain.js": "ok" });
  // Git stores arbitrary path bytes in the index without checking out a platform-specific filename.
  const blob = git(root, "rev-parse", "HEAD:plain.js");
  const entry = Buffer.concat([Buffer.from(`100644 ${blob}\tambiguous`), Buffer.from([0xff, 0])]);
  execFileSync("git", ["update-index", "-z", "--index-info"], { cwd: root, input: entry, stdio: ["pipe", "pipe", "pipe"] });
  await expect(collectGitSnapshot(root, {})).rejects.toThrow(/non-UTF-8 path/);
  expect((await readdir(root)).sort()).toEqual([".git", "plain.js"]);
});

it.each([
  ["--stage", "--others"],
  ["--name-status", "--numstat"],
])("waits for the sibling Git read when %s fails", async (failedArg, siblingArg) => {
  const root = repo({ "plain.js": "ok" });
  const failure = new Error("injected Git read failure");
  const original = execution.runCommand;
  let sibling: Promise<execution.CommandResult> | undefined;
  let siblingExit: number | undefined;
  vi.spyOn(execution, "runCommand").mockImplementation((command, args, options) => {
    if (args.includes(failedArg)) return Promise.reject(failure);
    if (args.includes(siblingArg)) {
      sibling = (async () => {
        await setTimeout(150);
        const result = await original(command, args, options);
        siblingExit = result.exitCode;
        return result;
      })();
      return sibling;
    }
    return original(command, args, options);
  });
  try {
    await expect(collectGitSnapshot(root, {})).rejects.toBe(failure);
    expect(siblingExit).toBe(0);
  } finally { await sibling; }
});

it("cancels sibling gates and waits for them before removing the execution worktree", async () => {
  const root = repo({ "plain.js": "ok" });
  const failure = new Error("injected gate failure");
  vi.spyOn(gates, "runTypecheck").mockRejectedValue(failure);
  let worktreeAtExit: string | undefined;
  vi.spyOn(gates, "runLint").mockImplementation(async (cwd, _tools, _enabled, limits) => {
    const signal = limits!.signal!;
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    await setImmediate();
    if (existsSync(cwd)) worktreeAtExit = cwd;
    throw new Error("sibling stopped after cancellation");
  });
  await expect(analyze(root, { base: "HEAD", head: "HEAD" })).rejects.toBe(failure);
  expect(worktreeAtExit).toBeTruthy();
  expect(worktreeAtExit).not.toBe(root);
  expect(existsSync(worktreeAtExit!)).toBe(false);
});

it("retires a registered worktree even if Git reports a late add failure", async () => {
  const root = repo({ "README.md": "base" });
  const before = git(root, "worktree", "list", "--porcelain");
  const original = execution.runCommand;
  let disposable = "";
  vi.spyOn(execution, "runCommand").mockImplementation(async (command, args, options) => {
    const result = await original(command, args, options);
    if (args.includes("worktree") && args.includes("add") && result.exitCode === 0) {
      disposable = args[args.indexOf("--detach") + 1]!;
      return { ...result, exitCode: 1, stderr: "injected late worktree-add failure" };
    }
    return result;
  });
  await expect(createExecutionSnapshot(root, "HEAD")).rejects.toThrow(/injected late/);
  expect(disposable).toBeTruthy();
  expect(existsSync(path.dirname(disposable))).toBe(false);
  expect(git(root, "worktree", "list", "--porcelain")).toBe(before);
});

it("concurrently releases the isolated tree without touching a linked dependency target", async () => {
  const root = repo({ "README.md": "base" });
  const installed = path.join(root, "node_modules");
  file(installed, "package/sentinel", "keep");
  const worktree = await createExecutionSnapshot(root, "HEAD");
  symlinkSync(installed, path.join(worktree.root, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await Promise.all([worktree.cleanup(), worktree.cleanup()]);
  expect(readFileSync(path.join(installed, "package/sentinel"), "utf8")).toBe("keep");
  expect(existsSync(worktree.root)).toBe(false);
});

it("skips the historical graph for documentation deletions and batches code deletion inputs", async () => {
  const root = repo({ "README.md": "documentation", "value.js": "export const value=1;", "value.test.js": "import './value.js';" });
  rmSync(path.join(root, "README.md"));
  const calls = vi.spyOn(execution, "runCommand");
  await analyze(root);
  expect(calls.mock.calls.some(([, args]) => args.includes("--batch"))).toBe(false);
  calls.mockClear();
  rmSync(path.join(root, "value.js"));
  await analyze(root);
  expect(calls.mock.calls.filter(([, args]) => args.includes("--batch"))).toHaveLength(1);
});

it.skipIf(process.platform === "win32")("records a replacement directory symlink without reading its tracked descendants through the link", async () => {
  const outside = repo({ "value.js": "outside" });
  const root = repo({ "src/value.js": "original" });
  rmSync(path.join(root, "src"), { recursive: true });
  symlinkSync(outside, path.join(root, "src"), "dir");
  const snapshot = await collectGitSnapshot(root, {});
  expect(snapshot.files.map(file => [file.path, file.status])).toEqual([["src", "untracked"], ["src/value.js", "deleted"]]);
  const before = snapshot.identity?.contentHash;
  file(outside, "value.js", "different outside content");
  expect((await captureSnapshotIdentity(root)).contentHash).toBe(before);
});

it("captures disk content for add/add conflicts without claiming that the merge is resolved", async () => {
  const root = repo({ "README.md": "base" });
  git(root, "switch", "-c", "topic");
  file(root, "new.js", "topic\n"); git(root, "add", "new.js"); git(root, "commit", "-m", "topic");
  git(root, "switch", "main");
  file(root, "new.js", "main\n"); git(root, "add", "new.js"); git(root, "commit", "-m", "main");
  expect(() => git(root, "merge", "topic")).toThrow();
  expect(git(root, "ls-files", "--unmerged")).toContain("new.js");
  const captured = await collectGitSnapshot(root, {});
  expect(captured.trackedFiles).toContain("new.js");
  expect(captured.files.find(item => item.path === "new.js")?.patch).toContain("<<<<<<<");
  expect(captured.identity).toMatchObject({ consistent: false, reason: expect.stringContaining("unresolved merge") });
});
