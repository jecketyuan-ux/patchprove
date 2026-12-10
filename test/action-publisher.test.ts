import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import YAML from "yaml";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePullRequest } from "../action/resolve-pr.mjs";
import { publishComment, MARKER } from "../action/post-comment.mjs";

const baseSha = "d".repeat(40), headSha = "a".repeat(40);
const associated = [{ number: 7, base: { sha: baseSha } }];
const liveRun = { id: 10, run_attempt: 1, event: "pull_request", status: "completed", conclusion: "success", head_sha: headSha };

describe("sticky comment publisher", () => {
  it.each(["attempt", "final-head", "live-attempt", "final-base"])("skips a stale %s immediately before publication", async (scenario) => {
    const dir = mkdtempSync(path.join(tmpdir(), "patchprove-comment-order-"));
    const eventPath = path.join(dir, "event.json"), commentFile = path.join(dir, "comment.md"), head = "a".repeat(40);
    writeFileSync(eventPath, JSON.stringify({ repository: { full_name: "owner/repo" }, workflow_run: { id: 10, run_attempt: 1, head_sha: head, pull_requests: associated } }));
    writeFileSync(commentFile, `${MARKER}\nOld result\n`);
    const responses = [
      { state: "open", head: { sha: head }, base: { sha: baseSha } },
      liveRun,
      [{ id: 2, body: `${MARKER}\n<!-- patchprove-run head=${head} run=10 attempt=${scenario === "attempt" ? 2 : 1} -->`, user: { type: "Bot", login: "github-actions[bot]" } }],
      { state: "open", head: { sha: scenario === "final-head" ? "b".repeat(40) : head }, base: { sha: scenario === "final-base" ? "c".repeat(40) : baseSha } },
      { ...liveRun, run_attempt: 2 },
    ];
    const methods: string[] = [];
    try {
      const message = await publishComment({ token: "fixture", eventPath, commentFile, fetchImpl: async (_url, options) => {
        methods.push(options?.method ?? "GET"); return new Response(JSON.stringify(responses.shift()));
      } });
      expect(message).toMatch(/Skipping stale/); expect(methods.every((method) => method === "GET")).toBe(true);
      expect(methods).toHaveLength(scenario === "attempt" ? 3 : scenario === "live-attempt" ? 5 : 4);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("does not let a completed old run overwrite the report for a newer PR head", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "patchprove-comment-stale-"));
    const eventPath = path.join(dir, "event.json"), commentFile = path.join(dir, "comment.md");
    writeFileSync(eventPath, JSON.stringify({ repository: { full_name: "owner/repo" }, workflow_run: { id: 10, run_attempt: 1, head_sha: "a".repeat(40), pull_requests: associated } }));
    writeFileSync(commentFile, `${MARKER}\nOld success\n`);
    const methods: string[] = [];
    try {
      const message = await publishComment({ token: "fixture", eventPath, commentFile, fetchImpl: async (_url, options) => {
        methods.push(options?.method ?? "GET");
        return new Response(JSON.stringify({ state: "open", head: { sha: "b".repeat(40) } }));
      } });
      expect(message).toMatch(/stale|head.*changed/i);
      expect(methods).toEqual(["GET"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it("paginates past a spoofed user marker, retries a transient response, and updates only the bot", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "patchprove-comment-"));
    const eventPath = path.join(dir, "event.json");
    const commentFile = path.join(dir, "comment.md");
    writeFileSync(eventPath, JSON.stringify({ repository: { full_name: "owner/repo" }, workflow_run: { id: 10, run_attempt: 1, head_sha: "a".repeat(40), pull_requests: associated } }));
    writeFileSync(commentFile, `${MARKER}\n## Report\n`);
    const calls: Array<{ url: string; options: RequestInit }> = [];
    const responses = [
      new Response("busy", { status: 503 }),
      new Response(JSON.stringify({ state: "open", head: { sha: headSha }, base: { sha: baseSha } })),
      new Response(JSON.stringify(liveRun)),
      new Response(JSON.stringify([{ id: 1, body: MARKER, user: { login: "github-actions[bot]", type: "User" } }, { id: 3, body: MARKER, user: { login: "other[bot]", type: "Bot" } }]), { headers: { link: '<https://api.github.com/page2>; rel="next"' } }),
      new Response(JSON.stringify([{ id: 2, url: "https://evil.invalid", body: MARKER, user: { login: "github-actions[bot]", type: "Bot" } }])),
      new Response(JSON.stringify({ state: "open", head: { sha: headSha }, base: { sha: baseSha } })),
      new Response(JSON.stringify(liveRun)),
      new Response(JSON.stringify({ id: 2 })),
    ];
    try {
      const message = await publishComment({ token: "fixture", eventPath, commentFile, delay: async () => {}, fetchImpl: async (url, options) => {
        calls.push({ url: String(url), options: options ?? {} });
        return responses.shift()!;
      } });
      expect(message).toBe("Updated sticky comment 2");
      expect(calls[4]!.url).toContain("page=2");
      expect(calls[7]!.url).toBe("https://api.github.com/repos/owner/repo/issues/comments/2");
      expect(calls[7]!.options.method).toBe("PATCH");
      expect(String(calls[7]!.options.body)).toContain(`${baseSha}...${headSha}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});


it("serializes publishers by resolved PR and retains waiting runs across attempts", () => {
  const workflow = YAML.parse(readFileSync(path.resolve(".github/workflows/publish-evidence.yml"), "utf8"));
  expect(workflow.jobs.resolve.permissions["pull-requests"]).toBe("read");
  expect(workflow.jobs.resolve.if).toContain("github.event.workflow.path == '.github/workflows/ci.yml'");
  expect(workflow.jobs.publish.concurrency).toEqual({
    group: "patchprove-comment-${{ needs.resolve.outputs.number }}", "cancel-in-progress": false, queue: "max",
  });
  const download = workflow.jobs.publish.steps.find((step: { uses?: string }) => step.uses?.startsWith("actions/download-artifact@"));
  expect(download.with.name).toContain("github.event.workflow_run.run_attempt");
});

it("keeps a failing verification gate after comment publication fails", () => {
  const action = YAML.parse(readFileSync(path.resolve("action/action.yml"), "utf8"));
  const publisher = action.runs.steps.find((step: { id?: string }) => step.id === "publish");
  const gate = action.runs.steps.find((step: { name: string }) => step.name === "Honor verification result");
  expect(publisher["continue-on-error"]).toBe(true);
  expect(gate.if).toBe("always()");
  const result = spawnSync("bash", ["-c", gate.run], { env: { ...process.env, STATUS: "1" }, encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/verification failed or incomplete/);
});

it("passes action inputs as literal argv and retains the verification status for the final gate", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "patchprove-action-"));
  const fixtureCli = path.join(dir, "cli.cjs");
  const argsFile = path.join(dir, "argv.json");
  const output = path.join(dir, "outputs");
  writeFileSync(fixtureCli, `require("node:fs").writeFileSync(process.env.ARGS_FILE, JSON.stringify(process.argv.slice(2))); process.stdout.write("${MARKER}\\nreport\\n"); process.exitCode = 1;`);
  try {
    execFileSync(process.execPath, [path.resolve("action/run.mjs")], { env: {
      ...process.env, PATCHPROVE_BIN: fixtureCli, ARGS_FILE: argsFile, RUNNER_TEMP: dir, GITHUB_OUTPUT: output,
      INPUT_CWD: dir, INPUT_OUT: "with spaces.json", INPUT_SPEC: "literal$(touch unexpected)", INPUT_PROTOCOL: "1",
      INPUT_STRICT: "false", INPUT_TIMEOUT_MS: "1234", INPUT_ADAPTER_INPUT: "nx:task graph.json", INPUT_RECEIPT: "false",
      GITHUB_EVENT_NAME: "workflow_dispatch",
    } });
    const args = JSON.parse(readFileSync(argsFile, "utf8"));
    expect(args).toContain("literal$(touch unexpected)");
    expect(args).toContain("--no-strict");
    expect(args).toContain("nx:task graph.json");
    expect(readFileSync(output, "utf8")).toContain("cli_status=1\n");
    expect(readFileSync(path.join(dir, "patchprove-comment.md"), "utf8")).toContain(MARKER);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.each([
  { label: "neither revision", base: "", head: "" },
  { label: "base only", base: "b".repeat(40), head: "" },
  { label: "head only", base: "", head: "c".repeat(40) },
  { label: "both revisions", base: "b".repeat(40), head: "c".repeat(40) },
])("fills only missing PR revisions when given $label", ({ base, head }) => {
  const dir = mkdtempSync(path.join(tmpdir(), "patchprove-action-revisions-"));
  const fixtureCli = path.join(dir, "cli.cjs");
  const argsFile = path.join(dir, "argv.json");
  const eventPath = path.join(dir, "event.json");
  const eventBase = "d".repeat(40), eventHead = "e".repeat(40);
  writeFileSync(fixtureCli, `require("node:fs").writeFileSync(process.env.ARGS_FILE, JSON.stringify(process.argv.slice(2)));`);
  writeFileSync(eventPath, JSON.stringify({ pull_request: { base: { sha: eventBase }, head: { sha: eventHead } } }));
  try {
    execFileSync(process.execPath, [path.resolve("action/run.mjs")], { env: {
      ...process.env, PATCHPROVE_BIN: fixtureCli, ARGS_FILE: argsFile, RUNNER_TEMP: dir,
      INPUT_CWD: dir, INPUT_BASE: base, INPUT_HEAD: head, INPUT_RECEIPT: "false",
      GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath,
    } });
    const args: string[] = JSON.parse(readFileSync(argsFile, "utf8"));
    expect(args.filter((arg) => arg === "--base")).toHaveLength(1);
    expect(args.filter((arg) => arg === "--head")).toHaveLength(1);
    expect(args[args.indexOf("--base") + 1]).toBe(base || eventBase);
    expect(args[args.indexOf("--head") + 1]).toBe(head || eventHead);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("resolves an open fork PR by exact repository, branch and commit when GitHub omits associations", async () => {
  const event = { repository: { full_name: "owner/repo" }, workflow_run: {
    id: 10, run_attempt: 1, event: "pull_request", repository: { full_name: "owner/repo" }, head_repository: { full_name: "fork/repo" },
    head_branch: "work", head_sha: headSha, pull_requests: [],
  } };
  const candidate = { state: "open", number: 7, base: { repo: { full_name: "owner/repo" }, sha: baseSha },
    head: { repo: { full_name: "fork/repo" }, ref: "work", sha: headSha } };
  const fetchPrs = (data: unknown[], attempt = 1) => async (url: string | URL | Request) => {
    if (String(url).endsWith("/actions/runs/10")) return Response.json({ ...liveRun, run_attempt: attempt });
    expect(new URL(String(url)).searchParams.get("head")).toBe("fork:work");
    return Response.json(data);
  };
  expect(await resolvePullRequest(event, { token: "fixture", fetchImpl: fetchPrs([candidate]) })).toEqual({ number: 7, base: baseSha });
  expect(await resolvePullRequest(event, { token: "fixture", fetchImpl: fetchPrs([candidate], 2) })).toBeNull();
  expect(await resolvePullRequest(event, { token: "fixture", fetchImpl: fetchPrs([candidate, { ...candidate, number: 8 }]) })).toBeNull();
  expect(await resolvePullRequest(event, { token: "fixture", fetchImpl: fetchPrs([{ ...candidate, head: { ...candidate.head, sha: baseSha } }]) })).toBeNull();
});

it("binds the produced evidence and exit to the selected PR revision without mislabeling custom ranges", () => {
  const root = mkdtempSync(path.join(tmpdir(), "patchprove-pr-refs-"));
  const outputs = mkdtempSync(path.join(tmpdir(), "patchprove-pr-outputs-"));
  const git = (...args: string[]) => execFileSync("git", args, {cwd: root, encoding: "utf8"}).trim();
  function change(file: string, content: string): string {
    writeFileSync(path.join(root, file), content);
    git("add", file);
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "revision");
    return git("rev-parse", "HEAD");
  }
  try {
    git("init", "-q");
    const initial = change("README.md", "First\n");
    const docs = change("README.md", "Second\n");
    const head = change("value.js", "export const value = 1;\n");
    change("extra.md", "Checkout only\n");
    const eventPath = path.join(outputs, "event.json");
    writeFileSync(eventPath, JSON.stringify({ pull_request: {base: {sha: initial}, head: {sha: head}} }));
    const cases = [
      { requestedBase: "", requestedHead: "", base: initial, head, files: ["README.md", "value.js"], status: 1 },
      { requestedBase: docs, requestedHead: "", base: docs, head, files: ["value.js"], status: 1 },
      { requestedBase: "", requestedHead: docs, base: initial, head: docs, files: ["README.md"], status: 0 },
      { requestedBase: docs, requestedHead: docs, base: docs, head: docs, files: [], status: 0 },
    ];
    for (const [i, item] of cases.entries()) {
      const out = path.join(outputs, `${i}.json`), summary = path.join(outputs, `${i}.outputs`);
      execFileSync(process.execPath, [path.resolve("action/run.mjs")], { env: {
        ...process.env, INPUT_CWD: root, INPUT_OUT: out, INPUT_HEAD: item.requestedHead, INPUT_BASE: item.requestedBase,
        INPUT_RECEIPT: "false", PATCHPROVE_BIN: path.resolve("dist/cli.js"), RUNNER_TEMP: outputs,
        GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: summary,
      }, stdio: "pipe" });
      const proof = JSON.parse(readFileSync(out, "utf8"));
      expect(proof.range).toMatchObject({base: item.base, head: item.head});
      expect(proof.verification.status).toBe(item.status === 0 ? "passed" : "incomplete");
      expect(proof.impact.changedFiles.map((file: {path: string}) => file.path).sort()).toEqual(item.files);
      expect(readFileSync(summary, "utf8")).toContain(`cli_status=${item.status}\n`);
      expect(readFileSync(summary, "utf8")).toContain(`matches_pr=${i === 0}\n`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outputs, { recursive: true, force: true });
  }
}, process.platform === "win32" ? 120_000 : 90_000);
