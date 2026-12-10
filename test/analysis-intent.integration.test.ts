import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it, vi } from "vitest";
import { provePatch } from "../src/mcp-tools.js";
import { createMcpServer } from "../src/mcp.js";
import { analyzeAndWrite } from "../src/run.js";

const fixtures: string[] = [];
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "patchprove-request-"));
  fixtures.push(root);
  const repo = path.join(root, "project");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-q");
  writeFileSync(path.join(repo, "evidence.json"), '{"application":"original"}\n');
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  return { repo, root };
}
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of fixtures.splice(0)) await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
});

it("includes an application's own evidence.json in read-only verification", async () => {
  const { repo } = fixture();
  writeFileSync(path.join(repo, "evidence.json"), '{"application":"changed"}\n');
  vi.stubEnv("PATCHPROVE_SIGNING_KEY", "hmac:request-only-test-value");
  const result = await provePatch({ cwd: repo });
  expect(result.evidence.impact.changedFiles.some(file => file.path === "evidence.json")).toBe(true);
  expect(process.env.PATCHPROVE_SIGNING_KEY).toBe("hmac:request-only-test-value");
  await expect(provePatch({ cwd: repo, out: "evidence.json" })).rejects.toThrow(/Artifact destination/);
  expect(readFileSync(path.join(repo, "evidence.json"), "utf8")).toBe('{"application":"changed"}\n');
});

it("resolves a relative SDK cwd once and checks the same nested destination it writes", async () => {
  const { repo } = fixture();
  const sub = path.join(repo, "nested");
  mkdirSync(sub);
  const out = "evidence.json";
  const params = { cwd: path.relative(process.cwd(), sub), format: "json" as const, json: true, out, receipt: false };
  await analyzeAndWrite(params);
  expect(existsSync(path.join(sub, out + ".manifest.json"))).toBe(true);
  writeFileSync(path.join(sub, out), '{"application":"nested"}\n');
  await expect(analyzeAndWrite(params)).rejects.toThrow(/Artifact destination/);
  expect(readFileSync(path.join(sub, out), "utf8")).toContain("nested");
});

it.each(["prove_patch", "list_gaps"])("cancels a running %s over MCP before publication", async (name) => {
  const { repo, root } = fixture();
  const plugins = path.join(repo, ".patchprove", "plugins");
  const entered = path.join(root, "entered");
  const completed = path.join(root, "completed");
  const out = path.join(root, "output.json");
  mkdirSync(plugins, { recursive: true });
  writeFileSync(path.join(plugins, "observe.mjs"), [
    "import { writeFileSync } from 'node:fs';",
    "import { tmpdir } from 'node:os';",
    "import { setTimeout as delay } from 'node:timers/promises';",
    `writeFileSync(${JSON.stringify(entered)}, JSON.stringify({pid:process.pid, session:tmpdir(), hasKey:!!process.env.PATCHPROVE_SIGNING_KEY}));`,
    "await delay(1500);",
    `writeFileSync(${JSON.stringify(completed)}, 'completed');`,
    "export default {id:'sample',languages:['other'],extensions:['.sample'],isTestFile:()=>false,testCandidates:()=>[]};",
  ].join("\n"));
  vi.stubEnv("PATCHPROVE_SIGNING_KEY", "hmac:parent-only-test-value");
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  const client = new Client({ name: "test", version: "1" });
  const cancel = new AbortController();
  try {
    await server.connect(serverSide);
    await client.connect(clientSide);
    const request = client.callTool({ name, arguments: { cwd: repo, out, allowPlugins: true, receipt: false } }, undefined, { signal: cancel.signal });
    const rejected = expect(request).rejects.toThrow();
    await vi.waitFor(() => expect(existsSync(entered)).toBe(true), { timeout: 15000 });
    const marker = JSON.parse(readFileSync(entered, "utf8"));
    expect(marker.hasKey).toBe(false);
    cancel.abort();
    await rejected;
    await vi.waitFor(() => expect(() => process.kill(marker.pid, 0)).toThrow(), { timeout: 8000 });
    // MCP acknowledges cancellation before the parent releases the worker session.
    await vi.waitFor(() => expect(existsSync(marker.session)).toBe(false), { timeout: 8000 });
    expect(existsSync(completed)).toBe(false);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(out + ".manifest.json")).toBe(false);
  } finally {
    cancel.abort();
    await client.close();
    await server.close();
  }
}, 30000);
