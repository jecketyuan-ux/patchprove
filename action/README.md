# patchprove GitHub Action

Run the Action on `pull_request` with read-only contents permission, a checkout of the PR, and `fetch-depth: 0`. Pin the action to a reviewed commit. For forks or other untrusted code, set `comment: false` and publish the saved report from a separate trusted workflow. The action rejects `pull_request_target` analysis because repository tools execute patch code.

```yaml
permissions:
  contents: read
steps:
  - uses: actions/checkout@v4 # Pin to a reviewed commit in production.
    with:
      fetch-depth: 0
      persist-credentials: false
  - uses: jecketyuan-ux/patchprove/action@REVIEWED_COMMIT_SHA # Replace with the full reviewed SHA.
    with:
      fail-on: high
      comment: false
      isolate: true
```

The Action selects Node 22 and installs its build dependencies with npm engine checks enabled. On a PR, each omitted diff endpoint comes from the event. An explicit base or head overrides only its matching endpoint. The action writes protocol 2 evidence, an execution receipt, a manifest, and Markdown. `verification.status` must be `passed` for exit 0; failed checks, contracts, thresholds, incomplete required execution, and missing provenance cannot be hidden by a zero-gap summary. `--protocol 1` is available for compatibility through `protocol: '1'`.

Inputs mirror CLI options: `cwd`, `base`, `head`, `config`, `spec`, `baseline`, `fail-on`, `fail-on-new-gaps`, comma-separated `accept`, `ignore`, `disable-gate`, and `adapter-input`, plus `strict`, `isolate`, `timeout-ms`, `max-output-bytes`, `allow-plugins`, and `strict-config`. Artifact controls are `out`, `receipt` (`false` disables), `sign`, `upload-artifacts`, `upload-sarif`, and `sarif-file`. Signing reads `PATCHPROVE_SIGNING_KEY` from the analysis step environment. Keep signing material in a trusted workflow; repository tools do not receive it.

`comment` defaults to true. Publication uses `github-token` only in the publication step and updates a comment only when both its sticky marker and expected bot author match. Direct publication requires `pull-requests: write` and `actions: read` on the publication token, and a concurrency group keyed by PR number in the calling workflow. It publishes only evidence for the actual PR range. The publisher retries transient read requests and idempotent comment updates. Publication failures are reported separately and preserve the verification exit status. Upload steps and the final gate run even when publication fails.

Outputs are `status` (0 or 1 when analysis completes), `evidence` (absolute JSON path), and `comment-file` (Markdown path). The `patchprove-evidence` artifact contains the evidence, receipt, manifest, optional SARIF, and Markdown. The repository's trusted `workflow_run` example resolves an open PR in a read-only job, then serializes the writer by PR number. Its `queue: max` setting retains up to 100 pending publishers so a later arrival cannot displace the only waiting result. For a fork whose event omits the PR association, it requires a unique match on the source repository, branch, and head. The publisher downloads the triggering run's attempt-specific artifact, checks both evidence refs against trusted inputs, and renders with the event's default-branch revision. Immediately before writing, it queries the current PR range and the run's latest attempt. The comment records both commits, run ID, attempt and link. If a selective re-run skips the evidence job, rerun that job to produce an artifact for that attempt. Review credentials, live fork resolution, and publication order on an authorized consumer PR before release. See the [publisher workflow](../.github/workflows/publish-evidence.yml).

Receipt verification can require a signature and a trusted key fingerprint:

```sh
patchprove receipt verify evidence.json --require-signature --trusted-key sha256:YOUR_KEY_FINGERPRINT
```

Historical receipts require the explicit `--allow-legacy` compatibility option.

Validate an artifact set before consuming its files:

```sh
patchprove artifacts verify evidence.json.manifest.json
```

The command returns JSON and exits 0 for a matching set, 1 for missing or altered artifacts, or 2 for an unreadable or invalid manifest. Receipts authenticate evidence content; the manifest checks the exact published bytes of every file in the set.

Output destinations must differ from verification inputs. For example, when `--baseline evidence.json` reads an existing pack, write the new pack with `--out current-evidence.json`. This also applies to MCP `baseline` and `out`; an overlapping destination is rejected before writing any artifact.
