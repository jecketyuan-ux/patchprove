import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readlink, rename, rm } from "node:fs/promises";
import { constants, createReadStream, createWriteStream, type Stats } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createDeflate, createInflate } from "node:zlib";
import { accountInput, assertInputActive, inputLimits, InputBudgetError } from "./input-budget.js";
import { runCommand, waitForAllOperations } from "./exec.js";
import type { SnapshotIdentity } from "./types.js";
import { canonicalPath, canonicalPathParent } from "./paths.js";

export interface SnapshotOptions {
  base?: string;
  head?: string;
  /** Repository-relative output paths (or directories) excluded from capture. */
  excludePaths?: string[];
}

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  input?: Buffer;
  acceptedCodes?: number[];
  maxOutputBytes?: number;
}
const gitBudget = new AsyncLocalStorage<{ signal?: AbortSignal; deadline?: number }>();

/** Each concurrent analysis has its own budget; cleanup can explicitly opt out. */
export function withGitExecutionBudget<T>(budget: { signal?: AbortSignal; deadline?: number }, action: () => Promise<T>): Promise<T> {
  return gitBudget.run(budget, action);
}

/** Git failures must never be interpreted as an empty, successful snapshot. */
export async function checkedGit(root: string, args: string[], options: GitOptions = {}): Promise<string> {
  const result = await gitResult(root, args, options);
  if (args.includes("-z") && result.stdoutBytes) {
    // Evidence path keys are Unicode strings. Never silently merge or truncate invalid Git filename bytes.
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdoutBytes); }
    catch { throw new Error("Git returned non-UTF-8 path metadata that cannot be represented in evidence"); }
  }
  return result.stdout;
}

async function gitResult(root: string, args: string[], options: GitOptions = {}) {
  const budget = gitBudget.getStore();
  if (budget?.signal?.aborted || budget?.deadline !== undefined && budget.deadline <= Date.now()) throw new Error("Git operation exceeded the verification deadline");
  const timeoutMs = Math.min(30_000, budget?.deadline === undefined ? 30_000 : Math.max(1, budget.deadline - Date.now()));
  const env = { ...options.env, GIT_OPTIONAL_LOCKS: "0" };
  const gitArgs = ["-c", "core.quotePath=false", ...args];
  const result = await runCommand("git", gitArgs, {
    cwd: root, timeoutMs, signal: budget?.signal, maxOutputBytes: options.maxOutputBytes ?? 32 * 1024 * 1024,
    env, input: options.input,
  });
  if (result.truncated) throw new Error("Git output exceeded the capture limit; refusing an incomplete snapshot");
  if (!(options.acceptedCodes ?? [0]).includes(result.exitCode)) {
    throw new Error(`git ${args[0] ?? "command"} failed (${result.exitCode}): ${result.stderr || result.stdout}`);
  }
  return result;
}

export async function repositoryRoot(cwd: string): Promise<string> {
  return (await checkedGit(cwd, ["rev-parse", "--show-toplevel"])).replace(/\r?\n$/, "");
}

async function resolveCommit(root: string, ref: string): Promise<string> {
  return (await checkedGit(root, ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`])).trim();
}

async function currentHead(root: string): Promise<string | null> {
  const output = await checkedGit(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { acceptedCodes: [0, 1] });
  if (output.trim()) return output.trim();
  const raw = await checkedGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"], { acceptedCodes: [0, 1] });
  if (raw.trim()) throw new Error("Git HEAD does not resolve to a valid commit");
  // An unborn symbolic branch is the only successful no-HEAD case.
  await checkedGit(root, ["symbolic-ref", "--quiet", "HEAD"]);
  return null;
}

export interface ResolvedSnapshotRefs {
  mode: "working-tree" | "range";
  base: string | null;
  head: string | null;
  mergeBase: string | null;
  currentHead: string | null;
  targetTree: string | null;
}

export async function resolveSnapshotRefs(root: string, options: SnapshotOptions = {}): Promise<ResolvedSnapshotRefs> {
  const checkout = await currentHead(root);
  if (options.base !== undefined || options.head !== undefined) {
    const base = await resolveCommit(root, options.base ?? "HEAD");
    const head = await resolveCommit(root, options.head ?? "HEAD");
    const mergeBase = (await checkedGit(root, ["merge-base", base, head])).trim();
    const targetTree = (await checkedGit(root, ["rev-parse", `${head}^{tree}`])).trim();
    return { mode: "range", base, head, mergeBase, currentHead: checkout, targetTree };
  }
  const targetTree = checkout ? (await checkedGit(root, ["rev-parse", `${checkout}^{tree}`])).trim() : null;
  return { mode: "working-tree", base: checkout, head: null, mergeBase: null, currentHead: checkout, targetTree };
}

export async function listVersionedFiles(root: string, ref: string): Promise<string[]> {
  return listTreeBlobs(root, await resolveCommit(root, ref));
}

async function listTreeBlobs(root: string, commit: string): Promise<string[]> {
  const output = await checkedGit(root, ["ls-tree", "-r", "-z", commit, "--"]);
  return output.split("\0").filter(Boolean).flatMap((record) => {
    const tab = record.indexOf("\t");
    return record.slice(0, tab).split(" ")[1] === "blob" ? [record.slice(tab + 1)] : [];
  });
}

export async function readVersionedFile(root: string, ref: string, filePath: string): Promise<string | null> {
  const resolved = await resolveCommit(root, ref);
  const entry = await checkedGit(root, ["ls-tree", "-z", resolved, "--", `:(literal)${filePath}`]);
  if (!entry) return null;
  if (!entry.startsWith("100") && !entry.startsWith("120000")) return null;
  return checkedGit(root, ["show", `${resolved}:${filePath}`]);
}

/** Load bounded historical graph inputs by immutable object ID, including paths with newlines. */
export async function readHistoricalInputs(root: string, commit: string, include: (file: string) => boolean) {
  const tree = await checkedGit(root, ["ls-tree", "-r", "-l", "-z", commit, "--"]);
  const files = new Set<string>();
  const contents = new Map<string, string>();
  const byOid = new Map<string, { oid: string; bytes: number; paths: string[] }>();
  const maxFiles = inputLimits().maxFiles;
  for (const entry of tree.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const [mode, kind, oid, size] = entry.slice(0, tab).trim().split(/\s+/);
    if (kind !== "blob" || !oid) continue;
    const file = entry.slice(tab + 1);
    files.add(file);
    if (files.size > maxFiles) throw new InputBudgetError("Historical tree exceeds maxFiles budget");
    if (!include(file) || mode === "120000") continue;
    const bytes = Number(size);
    accountInput(path.join(root, ".git", "patchprove-history", commit, file), bytes);
    const blob = byOid.get(oid) ?? { oid, bytes, paths: [] };
    blob.paths.push(file);
    byOid.set(oid, blob);
  }
  const blobs = [...byOid.values()];
  for (let start = 0; start < blobs.length;) {
    let end = start;
    let limit = 0;
    while (end < blobs.length) {
      const framedBytes = blobs[end]!.bytes + 128;
      if (end > start && limit + framedBytes > 4 * 1024 * 1024) break;
      limit += framedBytes;
      end++;
    }
    const batch = blobs.slice(start, end);
    const result = await gitResult(root, ["cat-file", "--batch"], {
      input: Buffer.from(batch.map(blob => blob.oid).join("\n") + "\n"), maxOutputBytes: limit,
    });
    const data = result.stdoutBytes ?? Buffer.from(result.stdout);
    let offset = 0;
    for (const blob of batch) {
      assertInputActive();
      const newline = data.indexOf(10, offset);
      const last = newline + 1 + blob.bytes;
      if (newline < offset || data.toString("ascii", offset, newline) !== `${blob.oid} blob ${blob.bytes}` || data[last] !== 10) {
        throw new Error("Incomplete Git batch response for historical inputs");
      }
      const text = data.toString("utf8", newline + 1, last);
      for (const file of blob.paths) contents.set(file, text);
      offset = last + 1;
    }
    start = end;
  }
  return { files, contents };
}

export interface WorktreeTree {
  tree: string;
  emptyTree: string;
  files: string[];
  untracked: Set<string>;
  contentHash: string;
  sparse: boolean;
  dirtySubmodule: boolean;
  unmerged: boolean;
  env: NodeJS.ProcessEnv;
  cleanup(): Promise<void>;
}

export function isSnapshotPathExcluded(filePath: string, paths: string[]): boolean {
  return paths.some((excluded) => filePath === excluded || filePath.startsWith(`${excluded.replace(/\/$/, "")}/`));
}

export function normalizedSnapshotExclusions(root: string, paths: string[] = []): string[] {
  return paths.map((file) => path.isAbsolute(file)
    ? path.relative(canonicalPath(root), canonicalPathParent(file)).split(path.sep).join("/")
    : file.split(path.sep).join("/").replace(/^\.\//, ""));
}

/** Git performs native clean conversion on an immutable copy. The raw execution bytes were already hashed. */
async function canonicalBlob(root: string, file: string, oid: string, bytes: number, objectDir: string, env: NodeJS.ProcessEnv): Promise<string> {
  const stored = path.join(objectDir, oid.slice(0, 2), oid.slice(2));
  const input = path.join(path.dirname(objectDir), "clean-input");
  let skip = Buffer.byteLength(`blob ${bytes}\0`);
  await pipeline(createReadStream(stored), createInflate(), async function* (chunks) {
    for await (const chunk of chunks) {
      assertInputActive();
      const data = chunk as Buffer;
      const offset = Math.min(data.length, skip);
      skip -= offset;
      if (data.length > offset) yield data.subarray(offset);
    }
  }, createWriteStream(input, { mode: 0o600 }), { signal: gitBudget.getStore()?.signal });
  // Git's auto-text conversion consults the real index. Only the object store is private here.
  const { GIT_INDEX_FILE: _privateIndex, ...objectEnv } = env;
  return (await checkedGit(root, ["hash-object", "-w", `--path=${file}`, "--", input], { env: objectEnv })).trim();
}

interface IndexFile { mode: string; oid: string; sparse: boolean; unmerged: boolean }
function indexFiles(data: string): Map<string, IndexFile> {
  const result = new Map<string, IndexFile>();
  for (const record of data.split("\0").filter(Boolean)) {
    const tab = record.indexOf("\t");
    const [tag, mode, oid, stage] = record.slice(0, tab).split(" ");
    const file = record.slice(tab + 1);
    if (stage === "0" && mode && oid) result.set(file, { mode, oid, sparse: tag === "S", unmerged: false });
    else if (!result.has(file)) result.set(file, { mode: "", oid: "", sparse: false, unmerged: true });
  }
  return result;
}

async function lstatIfPresent(file: string): Promise<Stats | undefined> {
  try { return await lstat(file); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** A Git directory cannot be reached through a worktree symlink. Keep the link itself as the input. */
function physicalDirectories(root: string) {
  const directories = new Map<string, boolean>([[".", true]]);
  async function present(dir: string): Promise<boolean> {
    const cached = directories.get(dir);
    if (cached !== undefined) return cached;
    const exists = await present(path.posix.dirname(dir)) && (await lstatIfPresent(path.join(root, dir)))?.isDirectory() === true;
    directories.set(dir, exists);
    return exists;
  }
  return present;
}

/** Build a final-disk tree without touching the user's index or storing blobs in their object database. */
export async function captureWorktreeTree(root: string, options: SnapshotOptions = {}): Promise<WorktreeTree> {
  const temporary = await mkdtemp(path.join(tmpdir(), "patchprove-tree-"));
  try {
    const store = await checkedGit(root, ["rev-parse", "--show-object-format", "--git-path", "objects"]);
    const firstLine = store.indexOf("\n");
    const format = store.slice(0, firstLine).trim();
    const objectPath = store.slice(firstLine + 1);
    if (format !== "sha1" && format !== "sha256") throw new Error(`Unsupported Git object format: ${format}`);
    const objectDirectory = path.join(temporary, "objects");
    await mkdir(objectDirectory);
    const env: NodeJS.ProcessEnv = {
      GIT_INDEX_FILE: path.join(temporary, "index"),
      GIT_OBJECT_DIRECTORY: objectDirectory,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [path.resolve(root, objectPath.replace(/\r?\n$/, "")), process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(path.delimiter),
    };
    const [indexData, untrackedOutput, versioned, config] = await waitForAllOperations([
      checkedGit(root, ["ls-files", "-t", "--stage", "-z"]),
      checkedGit(root, ["ls-files", "--others", "--exclude-standard", "-z"]),
      currentHead(root).then(commit => commit ? listTreeBlobs(root, commit) : []),
      checkedGit(root, ["config", "--null", "--get-regexp", "^core\\.(autocrlf|filemode)$"], { acceptedCodes: [0, 1] }),
    ]);
    const index = indexFiles(indexData);
    const settings = new Map(config.split("\0").filter(Boolean).map(record => {
      const newline = record.indexOf("\n");
      return [record.slice(0, newline), record.slice(newline + 1).toLowerCase()] as const;
    }));
    const tracksMode = !["false", "0", "off", "no"].includes(settings.get("core.filemode") ?? "true");
    const autoCrlf = ["true", "1", "on", "yes", "input"].includes(settings.get("core.autocrlf") ?? "false");
    const excluded = normalizedSnapshotExclusions(root, options.excludePaths);
    const untracked = new Set(untrackedOutput.split("\0").filter(Boolean));
    // These files affect policy even when a local ignore rule hides them from Git.
    const policyFiles = [".patchprove.yml", ".patchprove.yaml", "SPEC.md", ".patchprove/spec.yml", ".patchprove/spec.yaml"];
    const candidates = [...new Set([...index.keys(), ...versioned, ...untracked, ...policyFiles])].filter((file) => file && !isSnapshotPathExcluded(file, excluded)).sort();
    const attributeRecords = (await checkedGit(root, ["check-attr", "-z", "--stdin", "--all"], {
      input: Buffer.from(candidates.map(file => file + "\0").join("")),
    })).split("\0");
    const attributes = new Map<string, Map<string, string>>();
    for (let i = 0; i + 2 < attributeRecords.length; i += 3) {
      const file = attributeRecords[i]!, name = attributeRecords[i + 1]!, value = attributeRecords[i + 2]!;
      if (!["text", "eol", "crlf", "filter", "ident", "working-tree-encoding"].includes(name)) continue;
      const values = attributes.get(file) ?? new Map<string, string>();
      values.set(name, value); attributes.set(file, values);
    }
    let sparse = false;
    let dirtySubmodule = false;
    let unmerged = false;
    const content = createHash("sha256");
    const entries: Buffer[] = [];
    const files: string[] = [];
    const parentExists = physicalDirectories(root);
    for (const filePath of candidates) {
      assertInputActive();
      const absolute = path.join(root, filePath);
      const indexed = index.get(filePath);
      unmerged ||= indexed?.unmerged === true;
      const found = await parentExists(path.posix.dirname(filePath)) ? await lstatIfPresent(absolute) : undefined;
      if (!found) {
        if (indexed?.sparse) {
          accountInput(absolute, 0);
          entries.push(Buffer.from(`${indexed.mode} ${indexed.oid}\t${filePath}\0`));
          content.update(JSON.stringify([filePath, "sparse", indexed.mode, indexed.oid])).update("\0");
          sparse = true;
        }
        continue;
      }
      const stat: Stats = found;
      if (indexed?.mode === "160000" && stat.isDirectory()) {
        accountInput(absolute, 0);
        let oid = indexed.oid;
        const initialized = Boolean(await lstatIfPresent(path.join(absolute, ".git")));
        if (initialized) {
          oid = (await checkedGit(absolute, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
          if (await checkedGit(absolute, ["status", "--porcelain=v1", "-z", "--ignore-submodules=none"])) {
            dirtySubmodule = true;
          }
        }
        entries.push(Buffer.from(`160000 ${oid}\t${filePath}\0`));
        content.update(JSON.stringify([filePath, "gitlink", oid, initialized])).update("\0");
        continue;
      }
      if (!stat.isFile() && !stat.isSymbolicLink()) continue;
      const link = stat.isSymbolicLink() ? Buffer.from(await readlink(absolute)) : undefined;
      const size = link?.length ?? stat.size;
      accountInput(absolute, size);
      const mode = stat.isSymbolicLink() ? "120000" : !tracksMode
        ? (indexed?.mode === "100755" ? "100755" : "100644") : (stat.mode & 0o111) !== 0 ? "100755" : "100644";
      let hasCRLF = false;
      let trailingCR = false;
      const digest = createHash(format);
      const pending = path.join(temporary, `blob-${files.length}`);
      content.update(JSON.stringify([filePath, mode, size])); content.update("\0");
      async function* chunks() {
        const header = Buffer.from(`blob ${size}\0`); digest.update(header); yield header;
        if (link) { digest.update(link); content.update(link); yield link; return; }
        const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const before = await handle.stat();
          if (!before.isFile() || before.ino !== stat.ino || before.dev !== stat.dev || before.size !== size) throw new InputBudgetError(`Snapshot input changed before capture: ${filePath}`);
          let captured = 0;
          for await (const value of handle.createReadStream({ autoClose: false, highWaterMark: 64 * 1024 })) {
            assertInputActive();
            const chunk = value as Buffer; captured += chunk.length;
            if (captured > size) throw new InputBudgetError(`Snapshot input grew during capture: ${filePath}`);
            hasCRLF ||= trailingCR && chunk[0] === 10 || chunk.includes("\r\n");
            trailingCR = chunk[chunk.length - 1] === 13;
            digest.update(chunk); content.update(chunk); yield chunk;
          }
          const after = await handle.stat();
          if (captured !== size || after.size !== size || after.mtimeMs !== before.mtimeMs) throw new InputBudgetError(`Snapshot input changed during capture: ${filePath}`);
        } finally { await handle.close(); }
      }
      await pipeline(Readable.from(chunks()), createDeflate(), createWriteStream(pending, { mode: 0o600 }), { signal: gitBudget.getStore()?.signal });
      let oid = digest.digest("hex");
      const directory = path.join(objectDirectory, oid.slice(0, 2));
      await mkdir(directory, { recursive: true });
      await rename(pending, path.join(directory, oid.slice(2)));
      const attrs = attributes.get(filePath);
      const attributeConversion = ["ident", "working-tree-encoding", "filter"].some(name => attrs?.get(name) && attrs.get(name) !== "unset");
      const mayNormalize = attrs?.get("text") !== "unset" &&
        (attrs?.has("eol") || attrs?.has("text") || attrs?.has("crlf") || autoCrlf);
      if (!link && (attributeConversion || hasCRLF && mayNormalize)) oid = await canonicalBlob(root, filePath, oid, size, objectDirectory, env);
      entries.push(Buffer.from(`${mode} ${oid}\t${filePath}\0`));
      files.push(filePath);
      content.update("\0");
    }
    await checkedGit(root, ["read-tree", "--empty"], { env });
    const emptyTree = (await checkedGit(root, ["write-tree"], { env })).trim();
    if (entries.length > 0) await checkedGit(root, ["update-index", "-z", "--index-info"], { env, input: Buffer.concat(entries) });
    const tree = (await checkedGit(root, ["write-tree"], { env })).trim();
    return { tree, emptyTree, files, untracked, sparse, dirtySubmodule, unmerged, contentHash: content.digest("hex"), env, cleanup: () => rm(temporary, { recursive: true, force: true }) };
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
}

export const snapshotDiffArgs = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", "--diff-algorithm=myers", "--no-indent-heuristic"];
export const snapshotPatchArgs = [...snapshotDiffArgs, "--unified=3", "--inter-hunk-context=0"];

export function bindSnapshotHash(refs: ResolvedSnapshotRefs, value: string): string {
  const { mode, base, head, mergeBase, currentHead } = refs;
  return createHash("sha256").update(JSON.stringify({ mode, base, head, mergeBase, currentHead })).update("\0").update(value).digest("hex");
}

export async function captureSnapshotIdentity(cwd: string, options: SnapshotOptions = {}): Promise<SnapshotIdentity> {
  const root = await repositoryRoot(cwd);
  const before = await resolveSnapshotRefs(root, options);
  const first = await captureWorktreeTree(root, options);
  try {
    const from = before.mode === "range" ? before.mergeBase! : before.currentHead ?? first.emptyTree;
    const to = before.mode === "range" ? before.head! : first.tree;
    const pathspecs = normalizedSnapshotExclusions(root, options.excludePaths).map((file) => `:(exclude,literal)${file}`);
    const patch = await checkedGit(root, ["diff", ...snapshotPatchArgs, "--binary", "--full-index", from, to, "--", ...pathspecs], { env: first.env });
    const second = await captureWorktreeTree(root, options);
    try {
      const after = await resolveSnapshotRefs(root, options);
      const stable = first.contentHash === second.contentHash && first.tree === second.tree && JSON.stringify(before) === JSON.stringify(after);
      const targetMatches = before.mode === "working-tree" || !(await checkedGit(root, ["diff", ...snapshotDiffArgs, "--name-only", "-z", before.head!, first.tree, "--", ...pathspecs], { env: first.env }));
      const unavailable = first.unmerged || second.unmerged ? "Git index contains unresolved merge stages" :
        first.dirtySubmodule || second.dirtySubmodule ? "Submodule contains uncommitted content outside the recorded Gitlink" :
        patch && (first.sparse || second.sparse) ? "Sparse checkout omits versioned files from the execution tree" : undefined;
      const consistent = stable && targetMatches && !unavailable;
      return {
        algorithm: "sha256", version: 1, mode: before.mode,
        base: before.base, head: before.head, mergeBase: before.mergeBase,
        currentHead: before.currentHead,
        tree: before.mode === "range" ? before.targetTree : first.tree,
        contentHash: bindSnapshotHash(before, first.contentHash),
        patchHash: bindSnapshotHash(before, patch),
        dirty: Boolean(await checkedGit(root, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=none", "--", ".", ...pathspecs])),
        consistent,
        excludedPaths: normalizedSnapshotExclusions(root, options.excludePaths),
        ...(!consistent ? { reason: !stable ? "Repository contents or refs changed during snapshot capture" : !targetMatches ? "Working-tree contents differ from the requested head" : unavailable } : {}),
      };
    } finally { await second.cleanup(); }
  } finally { await first.cleanup(); }
}

/** Check out only versioned target contents; caller must explicitly provision matching dependencies. */
export async function createExecutionSnapshot(cwd: string, head: string): Promise<{ root: string; cleanup(): Promise<void> }> {
  const source = await repositoryRoot(cwd);
  const resolved = await resolveCommit(source, head);
  const temporary = await mkdtemp(path.join(tmpdir(), "patchprove-execution-"));
  const root = path.join(temporary, "tree");
  const removeWorktree = () => withGitExecutionBudget({}, () => checkedGit(source, ["worktree", "remove", "--force", "--force", root]));
  let adding = false;
  try {
    const entries = await checkedGit(source, ["ls-tree", "-r", "-l", "-z", resolved]);
    for (const entry of entries.split("\0").filter(Boolean)) {
      const tab = entry.indexOf("\t");
      const [, kind, , bytes] = entry.slice(0, tab).trim().split(/\s+/);
      if (kind === "blob") accountInput(path.join(root, entry.slice(tab + 1)), Number(bytes));
    }
    adding = true;
    await checkedGit(source, ["-c", `core.hooksPath=${path.join(temporary, "no-hooks")}`, "-c", "submodule.recurse=false", "-c", "core.autocrlf=false", "-c", "core.eol=lf", "-c", "core.sparseCheckout=false", "worktree", "add", "--detach", root, resolved]);
  } catch (error) {
    if (adding) {
      try {
        const listing = await withGitExecutionBudget({}, () => checkedGit(source, ["worktree", "list", "--porcelain", "-z"]));
        const registered = listing.split("\0").some(field => field.startsWith("worktree ") &&
          path.relative(canonicalPath(root), canonicalPath(field.slice(9))) === "");
        if (registered) await removeWorktree();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `Failed to clean up interrupted execution worktree: ${root}`);
      }
    }
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }
  let cleanup: Promise<void> | undefined;
  let registered = true;
  async function release(): Promise<void> {
    if (registered) { await removeWorktree(); registered = false; }
    await rm(temporary, { recursive: true, force: true });
  }
  return { root, cleanup() {
    return cleanup ??= release().catch(error => { cleanup = undefined; throw error; });
  } };
}
