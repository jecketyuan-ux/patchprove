#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const isCommit = (value) => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
export const isRepo = (value) => typeof value === "string" && /^[\w.-]+\/[\w.-]+$/.test(value);

export function latestAttemptMatches(latest, id, attempt, completedHead) {
  return latest.id === id && latest.run_attempt === attempt &&
    (!completedHead || (latest.event === "pull_request" && latest.head_sha === completedHead && latest.status === "completed" &&
      ["success", "failure"].includes(latest.conclusion)));
}

export async function resolvePullRequest(event, { token, apiUrl = "https://api.github.com", fetchImpl = fetch }) {
  const repo = event.repository?.full_name;
  const run = event.workflow_run;
  if (!isRepo(repo) || run?.repository?.full_name !== repo || run.event !== "pull_request" || !isCommit(run.head_sha)) {
    throw new Error("Invalid source workflow repository, event, or head");
  }
  const get = async (endpoint) => {
    const response = await fetchImpl(`${apiUrl}/repos/${repo}/${endpoint}`, {
      headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`GitHub PR lookup failed: ${response.status}`);
    return response;
  };
  const associations = run.pull_requests ?? [];
  let candidates;
  if (associations.length) {
    if (associations.length !== 1) return null;
    const number = associations[0].number;
    if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid associated PR number");
    candidates = [await (await get(`pulls/${number}`)).json()];
  } else {
    // GitHub can omit fork PR associations. Resolve only an unambiguous exact branch, repository and commit.
    const source = run.head_repository?.full_name;
    if (!isRepo(source) || !run.head_branch) return null;
    const query = new URLSearchParams({ state: "open", head: `${source.split("/")[0]}:${run.head_branch}`, per_page: "100" });
    const response = await get(`pulls?${query}`);
    if (response.headers.get("link")?.includes('rel="next"')) return null;
    candidates = (await response.json()).filter((pr) => pr.head?.repo?.full_name === source && pr.head?.ref === run.head_branch);
  }
  const matches = candidates.filter((pr) => pr.state === "open" && pr.base?.repo?.full_name === repo &&
    pr.head?.sha === run.head_sha && isCommit(pr.base?.sha) && Number.isSafeInteger(pr.number) && pr.number > 0 &&
    (!associations[0]?.base?.sha || associations[0].base.sha === pr.base.sha));
  if (matches.length !== 1) return null;
  if (!Number.isSafeInteger(run.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1) {
    throw new Error("Invalid source workflow run or attempt");
  }
  const latest = await (await get(`actions/runs/${run.id}`)).json();
  return latestAttemptMatches(latest, run.id, run.run_attempt, run.head_sha)
    ? { number: matches[0].number, base: matches[0].base.sha } : null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const pr = await resolvePullRequest(event, { token: process.env.GITHUB_TOKEN, apiUrl: process.env.GITHUB_API_URL });
  if (pr) appendFileSync(process.env.GITHUB_OUTPUT, `number=${pr.number}\nbase=${pr.base}\n`);
  else console.log("Skipping publication. The workflow has no unique current PR range.");
}
