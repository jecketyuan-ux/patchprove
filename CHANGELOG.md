# Changelog

All notable changes to this project are documented here.

## 2.0.0 — Unreleased implementation

This section describes the current checkout. It does not announce an npm publication, release tag, executed hosted CI matrix, or live host validation. Earlier entries describe their historical version behavior.

### Added

- Evidence 2.1 stabilization adds per-analysis process lifetime, actual plugin provenance, optional raw-report retention through `--reports-dir`, and explicit repository identity for portable baselines. Readers retain historical signed bytes; new provenance is not backfilled into old evidence. See [migration](docs/migration-v2.md).
- Candidate-bound release acceptance validates the actual tarball, clean source/runtime identity, current-head CI and forty-four real host/GitHub/Windows cases. Missing/failed/incomplete/not-run cases block stable release. Validator contract tests do not establish live acceptance.
- Two independent full-suite seed regressions exercise changed-test importers and static imports between comment-marker strings. The ordinary npm package excludes historical raw validation archives while retaining current support instructions.
- Protocol 2 evidence with required snapshot identity, verification plan, per-unit execution records, effective policy, and a shared `passed | failed | incomplete` decision. Strict verification is the default; `--protocol 1` emits compatibility evidence 1.3.0.
- Final-working-tree and resolved-range capture, content/patch digests, drift detection, and optional isolated execution trees. Range evidence cannot silently claim verification of a different checkout.
- Bounded subprocess output/deadlines, timeout/cancellation metadata, process-tree cleanup, tool-version evidence, and signing/authentication-variable filtering for child processes.
- Semantic gap/finding fingerprints, separate baseline scope/severity changes and compatibility diagnostics, and shared versioned runtime readers that validate required structure while retaining additive optional fields.
- Version 2 receipt envelopes binding evidence/execution digests, snapshot, policy, decision, and exit metadata; explicit `--require-signature` and Ed25519 `--trusted-key` policy. Unsigned integrity and signer trust remain distinct.
- Digest manifests for artifact sets, explicit artifact controls across supported entry points, export-based Nx/Turbo/testmon evidence adapters, and an optional offline Cosign bundle verifier.
- Schema-generated wire types and CI drift checks; independent `artifacts verify`; official SARIF Schema validation and real reviewdog/Cosign offline smoke evidence.

### Fixed

- Verification now binds symbolic ranges in the caller checkout, accounts for tests reached across package and language boundaries, and checks TypeScript project references and JUnit assertions. Read-only MCP calls preserve project inputs, cancellation reaches the worker, and signing keys can be rotated between requests. PR publication verifies the live revision and attempt. See the [upgrade and migration checklist](docs/upgrades/2.0-verification.md).

- Added-line parsing preserves valid `++` source lines for both secret scanners. Changed tests retain known dependent tests, JS/TS import extraction uses an AST, execution identities preserve legal special paths, explicit Action head parameters take precedence, and receipt explanations distinguish modern authenticated metadata from historical scope.
- Git state/path boundaries, changed-test selection, partial multilingual execution, conservative mapping unions, and missing-runner/zero-collection handling.
- Invalid acceptance-policy types, external-plugin source classification in contracts, and aggregate gap acceptance requiring complete path coverage. Acceptance rules support identity, ownership, expiry, and ticket metadata; findings remain independent.
- Protocol 2 unknown-config-key errors, explicit external-plugin permission, effective-policy provenance, and protocol 2 missing-key signing errors.
- MCP parameter forwarding/package-bin launchers, scoped initialization merges, host response boundaries, and Action publication failures preserving the verification gate.

### Migration and validation

- Historical receipt 1.2 canonicalization/signatures remain evidence-only; CLI verification requires explicit `--allow-legacy`. Protocol 2 signatures cover the new envelope rather than changing the old algorithm silently.
- Updated public claims distinguish mapped tests from branch assertions, stable canonical inputs from identical diffs, native validation from fixtures, and advisory host responses from enforcement. No cloud/telemetry capability was added.
- See [migration](docs/migration-v2.md), [validation](docs/validation.md), and [ecosystem boundaries](docs/ecosystem.md). Publication and externally executed platform/host validation remain separate steps.

## 1.2.0 — 2026-09-03

### Added

- **Hashable evidence receipts** — `patchprove run` writes `<out>.receipt.json` by default (`--receipt [path]`, `--no-receipt` to skip). The receipt stores a canonical SHA-256 of the evidence (wall-clock `generatedAt`, `checks[].durationMs` / `detail`, and the receipt pointer are excluded), plus `toolVersion`, `schemaVersion`, argv / options, exit code / fail-on outcome, and check command digests.
- **`patchprove receipt verify <evidence.json> [<receipt>]`** — recomputes the content hash and checks it against the receipt.
- **Optional signing** — `--sign` with `PATCHPROVE_SIGNING_KEY` (`hmac:<secret>` or a raw secret → HMAC-SHA256; `ed25519:<base64 PKCS8>` or a PEM private key → Ed25519). Missing key skips signing; the hash is still written.
- **Contract clauses in SARIF** — failed SPEC clauses appear as Code Scanning results alongside findings/gaps. Action `upload-sarif` documents `security-events: write`.
- **Schema stability** — `docs/schema.md` commits to additive 1.x / breaking major. Fixture packs are validated against the published schema in CI/tests.
- **Action artifacts + comment compare** — uploads `evidence.json` + receipt; sticky markdown shows the content hash and unchanged/changed vs the last comment or a baseline sibling receipt.

### Changed

- Package / `toolVersion` **1.2.0**. Evidence `schemaVersion` **1.2.0** (additive optional `receipt` pointer). The JSON Schema accepts any 1.x `schemaVersion`.

## 1.1.0 — 2026-09-03

### Added

- **Java / Gradle / Maven affected-test filtering** — multi-module path → subproject; package path → Surefire/Gradle FQCN (`gradle :api:test --tests com.acme.api.RouterTest`, `mvn -pl api -am test -Dtest=…`). Prefers Gradle when both tools exist; naming fallback otherwise.
- **Go module-path + `internal/` resolution** — parse `go.mod`; resolve in-module imports; coarse `internal/` visibility. `go test` targets affected packages (`./pkg`, `./pkg/...`), not a whole-module blind run.
- **Rust workspace / multi-crate mapping** — `[workspace]` members → crate; `cargo test -p <pkg>` for affected crates. Single-crate repos still work.
- **External plugin loading** — v1.1 API documented in `docs/plugins.md`. Load local JS modules from `.patchprove.yml` `plugins:`, `PATCHPROVE_PLUGINS`, or `.patchprove/plugins/*`. Built-ins stay default; remote URLs rejected. Example: `examples/plugins/widget.mjs`.
- Golden fixtures + regression tests: `test/fixtures/java-multimodule/`, `go-internal/`, `rust-workspace/`, `test/fixtures/golden/language-mapping.json`.

### Changed

- Package / `toolVersion` **1.1.0**. Evidence `schemaVersion` stays **1.0.0** (no new evidence fields).
- Affected-test gate iterates loaded plugins (built-ins + explicit extras).

## 1.0.0 — 2026-09-02

### Added

- **Contract / SPEC** — primary `.patchprove/spec.yml` (or a `SPEC.md` yaml fence / link). Declares `requiredGates`, `maxResidualRisk`, `requiredMappedTests`, `forbiddenUnproven`, `acceptedResidualRisk.policy`. `patchprove run` records `evidence.contract` (pass/fail + clauses). A failed loaded contract exits `1`.
- **Import-graph test mapping** for JS/TS (relative `import` / `require` / `import()`, reverse map from tests, one-hop BFS) and Python import heuristics. `mappingStrategy` / per-source `via`: `naming` | `coverage` | `graph`, plus `mappingFallbacks`.
- **Language plugins** — Go, Rust, Java (plus existing JS/TS and Python): naming, optional graph, `go test` / `cargo test` / `mvn`/`gradle` detection. Documented in `docs/plugins.md`.
- **Baseline comparison** — `--baseline`, auto-load `.patchprove/baseline.json` or config `baseline:`. New open gaps are regressions. `patchprove baseline save`. `--fail-on-new-gaps high|critical`.
- **Host integration** — Claude Code `SessionStart` + `SubagentStop` examples; Cursor rule pack at `examples/cursor/`. `init-agent` installs Cursor files by default (`--no-cursor` to skip).
- **Docs site** under `docs/` (GitHub Pages) including a [case study](docs/case-study.md).
- **Experimental Go thin launcher** (`go/`, `make go-build`) that execs the Node CLI. See `docs/standalone.md`.

### Changed

- Package / `toolVersion` **1.0.0**. Evidence `schemaVersion` **1.0.0**.
- Affected-test gate dispatches through language plugins (still vitest/jest/pytest for JS/Python).

## 0.3.0 — 2026-09-02

### Added

- **MCP server** (stdio) via `@modelcontextprotocol/sdk`:
  - `prove_patch` — same pipeline as `patchprove run` (`cwd`, `base`/`head`, `failOn`, `accept`, `config`, …) and returns structured evidence plus a short human summary
  - `list_gaps` — open (non-accepted) gaps from a fresh run or from `evidencePath`
  - bins: `patchprove-mcp` and `patchprove mcp` (`node dist/mcp.js`)
- **`patchprove hook stop|post`** — prints Claude Code or Cursor hook JSON after a local CLI run. Agents must not claim done while open gaps remain.
- **`patchprove init-agent`** — idempotent install of `.claude/skills/patchprove/SKILL.md`, merge of hook snippets into `.claude/settings.json`, and optional `.mcp.json`. `--force` overwrites; `--dry-run` prints the plan.
- Examples: `examples/hooks/` (Claude Code + Cursor), `examples/mcp/` config snippets, `examples/skills/patchprove/` for [cc-kit](https://github.com/jecketyuan-ux/cc-kit) (`npx cc-kit skill add <git-url>#examples/skills/patchprove`).
- `formatShortSummary` for MCP / hook output.

### Changed

- Package / `toolVersion` **0.3.0**. Evidence `schemaVersion` stays **0.2.0** (no new evidence fields).

## 0.2.0 — 2026-09-02

### Added

- Config file `.patchprove.yml` / `.patchprove.yaml` at the repo root (`failOn`, `ignorePaths`, `gates`, `acceptGaps`). CLI flags override or extend config.
- Known-accepted gaps via `acceptGaps` or `--accept`. They stay in the evidence pack (`accepted`, `acceptedReason`) but do not raise summary risk or trip `--fail-on`.
- Coverage-first test mapping: `coverage/coverage-final.json` (Istanbul/V8 or a source→tests map) and Cobertura `coverage.xml`, with naming-heuristic fallback. Evidence records `impact.mappingStrategy` (`naming` | `coverage`).
- `--ignore`, `--disable-gate`, `--sarif`, `--config`, and `--fail-on none`.
- GitHub Action: clearer markdown (open vs accepted gaps), optional `upload-sarif` via `github/codeql-action/upload-sarif`.
- `summary.acceptedGapCount`; JSON Schema bumped to `0.2.0`.
- Pack-ready `0.2.0` (`files`, `bin`, `publishConfig`). See `PUBLISH.md`. CI runs `npm pack --dry-run`.
- `ROADMAP.md`.

### Changed

- Human and markdown reports show mapping strategy and an Accepted gaps section.
- `schemaVersion` / package version `0.2.0` (additive fields; consumers should accept the new version).

## 0.1.0 — 2026-09-02

### Added

- `patchprove run` CLI: analyze `git diff` (working tree vs HEAD) or a `--base` / `--head` range.
- Coarse impact mapping for TypeScript/JavaScript and Python via naming heuristics.
- Deterministic gates when tools exist in the target repo: typecheck, lint, affected tests, secret scan.
- High-risk path highlighting for lockfiles, `.github/workflows/**`, and auth/crypto-ish paths.
- Versioned `evidence.json` plus JSON Schema at `schema/evidence.schema.json`.
- `--fail-on high|critical` exit status.
- GitHub Action under `action/` that posts or updates a sticky PR comment.
- Unit and integration tests for schema shape, risk classification, and test mapping.
