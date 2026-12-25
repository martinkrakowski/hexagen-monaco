# Changelog

Release notes for the co-published `@hexagen-monaco/sync` and
`@hexagen-monaco/arch-linter` packages (they share one version, tagged `vX.Y.Z`).

**Release order:** merge the bump PR → tag the squash commit `vX.Y.Z` →
`publish.yml` runs on the tag → approve the publish job (npm publishing now waits
for approval in the `npm-publish` environment) → then deploy. `deploy.yml` refuses to ship
`main` while the version in `packages/sync/package.json` is absent from npm
(F1 preflight, #432): a merged bump blocks deploys until it is published. That
is the guard working, not a fault to bypass.

## Unreleased

CLI: installing `@hexagen-monaco/sync` now also installs `@hexagen-monaco/arch-linter` at the same version, so architecture checks run without a second install.

**Changed: a real `hexagen sync` runs the project's build only with `--trust`.** Without `--trust` or `--no-preflight` the run stops before any generator writes. The build is started without a shell. `--check` and `--dry-run` are used as before. `SyncEngineOptions.trust` defaults to `false`. Generated projects pass `--trust` in their `sync` and `sync:force` scripts.

**Changed: `hexagen arch refactor rename-entity`, `rename-port` and `rename-use-case` need `--trust` to apply a rename,** because the checks run the project's scripts. `--dry-run` and `analyze` are used as before.

CLI: `hexagen ontology plan` lists what a change of the ontology will do to tables, links, access rules, agent tools, actions and certified elements, compared with a git ref or an older copy of the file. It writes no SQL and never connects to a database.

Templates: emitted projects build with the default answers. `LANGGRAPH_CHECKPOINTER` accepts `memory` or the backend chosen at install. Projects already generated keep their files.

Templates: resuming a paused LangGraph agent now continues from the pause instead of starting a new run, and a thread that is not paused is refused. Projects already generated keep their files; to re-apply, run `hexagen add langgraph --force`.

Web app: projects shared with you are listed under “Shared with me” on the projects page. Open one to edit it when you were given edit access; with view access it shows the name and manifest.

Templates: the emitted LLM adapter resolves its imports and exports the `llmClient` that the LangGraph example nodes call. Projects already generated keep their files; to re-apply, run `hexagen add llm-adapter langgraph --force` (add `llm-adapter-bedrock` if installed).

Web app: share a project from the project list or the project header. Give a person, an organisation or a team view or edit access by handle, and stop sharing again.

Web app: at most two project scans run at the same time (`SCAN_MAX_CONCURRENT`). A scan that finds no free place is refused with a request to try again in a minute, and does not count against the daily limit.

Web app: a project scan that is stopped at its time or output limit now ends with everything it started.

Web app: a repository scan whose result cannot be read now ends in an error, as an upload scan does.

Web app: building a project is now limited per account and UTC day: 50 generations and 10 exports (ZIP or GitHub), with a limit for all accounts together and 10 requests a minute. Each daily number is a setting (`QUOTA_USER_PROJECT`, `QUOTA_USER_EXPORT`, `QUOTA_GLOBAL_PROJECT`, `QUOTA_GLOBAL_EXPORT`; 0 closes the kind). These routes now check the signed-in account themselves. The file view keeps its files when a request fails and shows the server's message.

CLI: `hexagen ontology push` loads the project schema only with `--trust`.

The architecture check after `hexagen arch refactor rename-entity`, `rename-port` and `rename-use-case` runs the linter installed with this tool.

The build and typecheck checks after those commands start `yarn` with an argument list, without a shell except on Windows. A check that prints more than 1 MiB is no longer reported as failed for that reason; the limit is now 16 MiB per output stream. On Linux and macOS, when `yarn` is not on `PATH`, the error now reads `spawn yarn ENOENT`.

Web app: organisation settings, under Account. Create organisations, manage members and invitations, leave, and delete an empty organisation.

Web app: architecture changes can be proposed, accepted and undone on a saved project. Off by default (`ARCHITECTURE_CHANGES=on` turns it on).

Web app: daily limits now count per account, also for chat, decision extraction and governance suggestions, with a limit for all accounts together. Per account and UTC day: 3 generations, 30 chat messages, 5 scans. Each number is a setting (`QUOTA_USER_*`, `QUOTA_GLOBAL_*`). A free account generates at most 12 bounded contexts at a time (`QUOTA_USER_CONTEXTS`). After a dropped connection the web app no longer sends a generation again by itself.

Web app: In an organisation, a project can be deleted by its creator, a workspace admin or an organisation admin, and shared by its creator.

Web app: pushing a project to GitHub now has limits: a request of up to 8 MiB, 5,000 files, paths of up to 512 characters, and 20 pushes per minute per user.

**New: `hexagen ontology generate`, with an optional manifest key `ontology: { source, out_dir }`.** The command reads the domain ontology at `source` and writes the generated Drizzle schema, Zod contracts and row-level security policies into `out_dir`. `--dry-run` lists the files and writes nothing. A file in `out_dir` that does not carry the generated comment is never replaced without `--force`, and no file is deleted. `hexagen sync` does not generate these files. Without the key the generated files and exit codes are unchanged. A project that adds the key needs this version or later of both packages: older versions refuse a manifest with a key they do not know.

**`hexagen sync --check` also covers the generated ontology files.** With the `ontology` key, a missing or changed file exits 1 and is listed, and an ontology that cannot be read or does not validate exits 1 with its reason. The JSON line gains the key `ontology` (`null` without the manifest key); these files are never counted in `pending` or `files`.

**Ontology output: `rls.sql` can run any number of times.** It is one transaction that drops and recreates the policies it creates. Run it after every push or migration, before the application uses the database; `hexagen ontology generate` prints this after writing.

**Ontology output: links stay within one tenant.** Every entity table gets `tenant_ref` with a unique constraint, and every link column gets `<column>_ref` with a foreign key to it. PostgreSQL computes these columns: never write them. A whole selected row written back with `update().set(row)` or `onConflictDoUpdate({ set: row })` is refused (error 428C9). A declared `id` of type number or enum is refused, and `tenant_ref` and `<column>_ref` are reserved names. `SET NULL` and `ON UPDATE` actions are not possible on the new key. Each row stores one more value per link, and each entity row one for itself. Adding a link to an existing table rewrites it under an `ACCESS EXCLUSIVE` lock, so plan that for a quiet time.

**Ontology output: `schema.ts` declares the row-level policies.** `rls.sql` is still required after every change of the ontology. Run it after every push or migration, before the application uses the database.

**Ontology output: names fit PostgreSQL.** A foreign key name over 63 bytes is shortened in `schema.ts` and in the migration, and an enum type name over 63 bytes in `schema.ts`, so that PostgreSQL stores each name as written. A database that holds a cut name needs a one-time rename; see the sync README.

**New: `hexagen ontology push`.** It applies the generated schema and the policies of `rls.sql` to a database in one transaction and commits only when the check of the database passes. Without `--apply` it prints the plan and changes nothing. It refuses data loss, `TRUNCATE` and every statement of a kind it does not list, asks no question, and takes the database address from the environment only. It uses the `drizzle-kit`, `drizzle-orm` and `pg` of the project.

**Ontology output: a check of the database.** `generate` also writes `verify.ts`. Its `assertDatabaseReady` compares a database with the generated schema and `rls.sql` through the system catalogs, and throws with the table and object that differ. An application has to call it before it answers requests.

**Ontology migrations: identity keys get a unique index.** A table created by a new migration has the index `schema.ts` declares, with the same name and columns, in place of a unique constraint. A migration leaves the constraint of an existing table in place; a push replaces it with the index. `ON CONFLICT (columns)` works with both. `ON CONFLICT ON CONSTRAINT <name>` does not work on a new table.

Web app: a project can be saved as a copy.

Sync no longer writes a port or adapter stub that exports the same name as a file it writes for a cross-context relation (`rest-controller`, `external-service-client`, `message-publisher`, `event-listener`). Before, the barrel of such a generated project did not compile. The relation's file, with its operations or events, is the one written. In a project generated earlier, sync deletes neither file: it warns and names both, and you remove the older one.

Web app: Generate now updates the open project. Errors are shown, and the view changes only after a successful save.

Generated SQL now covers the link tables of many-to-many links.

Source maps keep line numbers but no longer contain source text.

Exit codes and the keys of the JSON line are unchanged. A project that passes with 0.20.0 passes with this version, unless its `linter-config.yaml` is larger than 1 MiB: that is now the same error as a file that does not parse (exit 2).

**New opt-in rule: `npm-package-in-application`.** With `application_packages.enforce: true` in `linter-config.yaml`, an npm package imported in an `application/` layer is a violation unless `application_package_allowlist` grants it to that context. The list has the shape of `domain_package_allowlist`. A wrong type or an unknown key inside the two new keys is a config error (exit 2). The rule is off by default, and while it is off every project's `Assumptions:` line counts one more opt-in rule off than before, also under `assumptions.rulesOff`.

**New opt-in rule: `dom-global-in-domain`.** With `domain_globals.enforce: true`, a browser global such as `window`, `document` or `localStorage` used as a value in a `domain/` layer is a violation. A wrong type or an unknown key inside `domain_globals` is a config error (exit 2). It is off by default and adds one more to the count of opt-in rules off.

**New opt-in rule: `source-outside-layers`.** With `source_outside_layers.enforce: true`, a source file directly under a context's `src/` is a violation unless it is `index.ts`, `server.ts`, `client.ts` or `cli.ts`, or `source_outside_layers_allowlist` names it. A wrong type, an unknown key or a value over its limit inside these two keys is a config error (exit 2). It is off by default and adds one more to the count of opt-in rules off.

`hexagen scan` runs the linter installed with the CLI: `@hexagen-monaco/arch-linter` must be installed beside `@hexagen-monaco/sync`. The report of a scan shows the scan's own findings. `hexagen report` runs the same linter, so its "Drift vs baseline" section is filled in. The linter step of `hexagen report` now stops after 60 s (it was 120 s); `ARCH_LINTER_TIMEOUT_MS` changes it.

The installed `hexagen-lint` is started by `hexagen sync`, `hexagen arch validate` and the manifest service with an argument list instead of a command string.

**Every module directory is inside the project.** `hexagen-lint` exits 2 when `layout.yaml`, or a context name or `monorepo.workspaces` in the manifest, puts a module outside the project root, and names the module. `hexagen adopt`, `bootstrap` and `scan` stop with a message when a `workspaces` pattern in `package.json` does the same. To cover folders side by side, pass the folder that contains them as `--root`. Workspace paths are written in one form: `./packages/a/` becomes `packages/a`.

**The linter reads the project's own files.** `hexagen-lint` exits 2 when `tsconfig` in `layout.yaml` is outside the project root; `--tsconfig <path>` still takes any file. A `./server` export has to name a file of its own package. Rule files, sources and other project files must be regular files of at most 32 MiB. The new flag `--contained`, off by default, reads nothing outside the root, also when `tsconfig.json` points there with `extends`, `include` or `paths`, or a link does. `hexagen scan` sets it, so a scan of a subfolder no longer uses a `tsconfig` above it.

`hexagen sync` and `hexagen manifest split` write only inside the workspace, with links resolved. A manifest name or a `generator.sync.stubs.naming` template that does not fit this ends the run with an error that names it. A naming template may still add a subfolder.

**Changed: `hexagen arch refactor` no longer commits by default.** Pass `--auto-commit` to commit; only the files the rename wrote are staged and committed, and a commit that fails ends the run with exit 1. The command now needs a git repository with no uncommitted changes (untracked files count). If the rename or its validation fails, only the files the rename wrote are restored. The diff of what was changed, or rolled back, is saved under `.hexagen/refactor/`, which is added to the repository's `info/exclude`, and its path is printed. A rename that changes no file, or that would move a file onto an existing one, is an error.

### Breaking

`hexagen_generate_manifest_pipeline` returns transaction ids; accept them to change the manifest.

The MCP tools `hexagen_initialize_feature_worktree`, `hexagen_submit_architectural_spec` and `hexagen_log_agent_remediation` take a `grant`: a signed grant of mode `write` that names the tool and covers the files under `.reports/<feature_id>/`. The remediation entry records the grant's `agent`; `agent_id` is now optional and, when sent, must equal it.

## 0.20.0

Exit codes are unchanged, and JSON output only gained the key `protectedRoot`. A project that passes with 0.19.0 passes with this version. An existing project gets no changed file unless it sets the new manifest key.

**New: `hexagen sync --check --check-root`.** `sync --check` does not count a difference in a protected root file (`turbo.json`, `tsconfig.base.json`, `.gitignore`, `.architecture/invariants/*` and the others `sync` never overwrites) as drift, because projects may edit them. With `--check-root`, off by default, such a difference exits 1. Nothing is written. Without the flag the exit code is unchanged, the check now ends with a note that names the files, and the JSON line gains `protectedRoot`.

**New optional manifest key: `monorepo.license`.** It sets the `license` field of the generated `package.json` files (root, packages and built-in apps). `private` stays `true`, and a `license` a package already has is kept. Without the key the generated files are unchanged.

**New Next.js apps start at `^15.5.31`.** The built-in app template declared `^15.0.0`. The major version is the same, and the `package.json` of an existing app is left alone.

**The generated `.gitignore` covers more.** New projects also ignore private keys and credential files, SQLite files, `*.tsbuildinfo`, `next-env.d.ts`, all local Yarn state, test reports, tool caches, editor files, `.worktrees/`, personal agent settings and `SYNC-MIGRATION-REPORT.md`. `.npmrc`, `.crt` certificates and shared `.vscode` settings stay visible. A `.pem` file is ignored even when it holds a public certificate; add a `!` line to commit one. An existing `.gitignore` is never changed without `--force-root`, and a `rootFiles.gitignore` template in the manifest still replaces the whole file. A project with the old generated file sees the difference as drift under `sync --check --check-root` until it adopts the new one or sets that template.

## 0.19.0

Exit codes are unchanged, and JSON output only gained keys. A project that passes with 0.18.0 passes with this version, with one exception: `hexagen-lint --strict-assumptions` now also counts module loads in the domain layer that no rule can judge, such as `import(name)`. A project that uses that flag and has such a call exits 1 until it is changed.

**The import rules also read re-exports, dynamic imports, `require` and import types.** A finding on one of these forms is a warning and an entry under `importForms` in the JSON line. `import_forms.enforce: true` in `linter-config.yaml`, off by default, makes them violations. Computed paths in the domain layer are listed under `assumptions.computedImports`.

**A pull request run lists the rules the change loosens.** With `--pr-diff`, `hexagen-lint` compares the rule files and the baseline with the base branch and names what is newly permitted, such as a new `depends_on` target or a wider allow-list. The list is a warning, a section of the pull request comment and `rulesLoosened` in the JSON line. `--fail-on-loosened`, off by default, exits 1 on any. `hexagen arch validate` gains `--base-ref <ref>` and the same JSON key.

**New: `hexagen arch diff --base <ref>`.** It says whether everything changed since a git ref is implementation only (exit 0) or changes a contract (exit 1), as text or with `--json`. It exits 2 when it could not run. `arch diff` without `--base` is unchanged.

**An event-bus link that names no events gets a typed listener.** The generated in-port was `handle(event: unknown)`, which the project's own linter refuses. New files take `{ readonly occurredAt: string }`. An existing listener file is left alone, also with `--force`, and is not reported as drift.

**New page: [What a green check means](docs/what-a-green-check-means.md).** It says what the architecture and sync checks cover, what they trust and what they do not check.

## 0.18.0

Exit codes are unchanged, and JSON output only gained keys. A project that passes with 0.17.4 passes with this version.

**A lint verdict says what it rests on.** `hexagen-lint` prints one `Assumptions:` line with counts and adds an `assumptions` object to its JSON line: accepted baseline entries, allow-list entries in effect, rules that are switched off or inactive, configuration keys that no rule reads, and modules that were not checked. `--assumptions` prints every entry. `--strict-assumptions`, off by default, exits 1 when something that should have been checked was not. `hexagen arch validate --json` gains `baseCompared` and `assumptions`.

**A declared module without a directory is named in a warning.** It used to be skipped without a word.

**`--staged` ends with "Partial check, no verdict"** instead of "Architecture is compliant", because it never checked the whole project. Its exit codes are unchanged.

**Violation messages say what is allowed and how to fix it.** All twelve rules print an `Allowed:` and a `Fix:` line. Rule names and baseline keys are unchanged.

**New command: `hexagen arch holes`.** It lists generated ports, use cases, adapters and types that were never implemented, as text or with `--json`. `--strict` refuses any; `.architecture/scaffold-ceiling.json` is an optional limit.

**The shipped agent guide names the architecture checks**, the order to run them in, and what must not be loosened to make them pass.

## 0.17.4

**Codec generators accept up to 256 ports per context.** The per-context and per-direction port bounds (`MAX_PORTS_PER_CONTEXT`, `MAX_PORTS_PER_DIRECTION`) were 64, which made `sync:check` fail for a context declaring 79 application in-ports. Both are now 256 and remain hard bounds: a longer list is still refused.

## 0.17.3

**Licensing for new versions.** The command-line toolchain (`sync`, `arch-linter`, the ontology compiler, the MCP server) is licensed under FSL-1.1-ALv2, the contract schemas under Apache-2.0, and the platform and generator packs are proprietary. Versions published before this change keep the licence they were released under. See `LICENSING.md` and ADR-0073.

**`hexagen arch validate` honours `ARCH_LINTER_TIMEOUT_MS`.** It used a fixed 30 s budget, so a loaded host ended the linter early and reported that nothing was checked. It now honours `ARCH_LINTER_TIMEOUT_MS` as `hexagen sync` does, and its default is 300 s (arch validate default 300 s; sync stays at 60 s).

## 0.17.2

**Tightened emitted codec bounds and runtime module validation.** Emitted string and array bounds use the same upper limits as the generated sample synthesis, `codec.runtimeModule` accepts only a package specifier, and error messages bound how much of a key or kind they repeat. The generated codec test pins one refusal reason for a Proxy.

## 0.17.1

**Hardened codec input handling.** `hexagen sync` now takes its proxy detector
by injection instead of a process-global installer, consults it before any
reflection on a value, and refuses when none is supplied. The generated codec
test asserts refusal reasons and covers a real Proxy, and it now imports the
emitted codec file under its emitted name.

## 0.17.0

**Typed port contracts and generated hostile-input codecs.** A manifest port may
now declare `contracts`, and `hexagen sync` emits a codec and an adversarial
test for each such port, written against the runtime module named by
`codec.runtimeModule` (default `@fleet/shared`). `hexagen-lint` gains the
`in-port-unknown` rule behind a ratchet baseline.

**Minor, not patch.** One new optional manifest field, two new generators and one
new lint rule. Ports without `contracts` produce no new output, and existing
projects see the new lint findings only as ratcheted baseline entries.

### `hexagen sync`

- Port schema and loader validation accept typed `contracts` per port (#920).
- Emits `<PortName>.codec.ts` per contract-bearing port (#921, #922).
- Emits `<PortName>.codec.test.ts`, an adversarial corpus test with a bounded sample synthesizer (#924).

### `hexagen-lint`

- New `in-port-unknown` rule: an application in-port may not accept `unknown`. Existing findings are suppressed through `.architecture/arch-lint-baseline.json` and ratcheted down; baseline parsing now refuses unknown keys, reserved keys and over-long fields (#923).

## 0.16.0

**Faster `hexagen sync`, and drift a caller can act on.** On a large consumer
tree, `sync --check` took about 20 seconds against more than 400 for 0.15.0 in
one measurement on 2026-11-02: port analysis is parsed once per run (#907,
#911). `sync --check --json` names each drifted file and reports per-phase
timings, and real runs can skip the whole-repo build with `--no-preflight`.

**Minor, not patch.** New keys in the `sync --check --json` line (additive under
the compatibility policy, so its `schemaVersion` stays 1) and one new option. No
existing output or exit code changes.

### `hexagen sync`

- Port analysis is memoised per run, keyed by one file snapshot and reset between runs (#907, #911).
- `sync --check --json` adds `timingsMs`: `gitStatus`, `preflight`, `generators`, `linter` and `total` (#912).
- `sync --check --json` adds `files`: each drifted path, workspace-relative and sorted, with its action, generator and reason (#914).
- `--no-preflight` skips the whole-repo build on a real run, leaving the build to the caller's gate (#913).

## 0.15.0

**Machine-readable contracts for the tools that consume hexagen.** Manifests
now name the generator that wrote them (`generator.name`), and
`hexagen arch validate --json` and `hexagen sync --check --json` each print one
versioned JSON line a caller can parse instead of scraping log text.
`hexagen manifest migrate` adds the marker to an existing project and is
stricter about the paths it will write.

**Minor, not patch.** One new manifest field, two new machine-readable outputs,
and a change to `arch validate`'s exit codes (ADR-0072): **a run that could not
check anything now exits 2, not 1.** A caller that tests only for non-zero is
unaffected. Generated projects pin `^<engine version>`, so a project scaffolded
by 0.14.x stays on 0.14.x until the pin is changed.

### `hexagen`

- Manifests now carry the identity marker `generator.name: "@hexagen-monaco/sync"`.
- `hexagen sync` writes it when it creates a new manifest (external mode, fresh target), and so does `hexagen bootstrap`.
- `hexagen manifest migrate` adds it to an existing project: in the side-car named by `workspace_config` for a split manifest, otherwise at the root.
- Absence stays valid, as legacy.
- `hexagen manifest migrate` is stricter about paths: it refuses a symlinked `.architecture`, a symlinked manifest or side-car, a side-car that resolves outside `.architecture/`, and a `.pre-migrate-backup` or `.tmp` path that exists as anything but a regular file. It exits 1 and writes nothing. Run it in the real directory.
- A manifest whose `generator.name` names another generator is refused by `migrate`, which names both values; its `schemaVersion` is not stamped in that run.
- Where a consumer reads it: `.architecture/manifest.yaml`, then the file `workspace_config` names, whose `generator` wins.
- `hexagen arch validate --json` prints one JSON line on stdout with keys
  `schemaVersion`, `command`, `status`, `exitCode`, `fresh`, `expired`,
  `baselineGrowth`, `filesScanned`, `reason`.
- Exit codes are now `0` compliant, `1` violations, `2` could not run.
  **A broken manifest or a missing linter now exits 2 instead of 1.** A caller
  that checks only "non-zero" is unaffected, and one that tests for exactly 1
  must accept 2. Generated projects' `lint:arch` script runs
  `hexagen arch validate` (`packages/sync/src/generators/root-file-templates.ts:37`),
  so the same applies there.
- **A crashed linter and a missing manifest both exit 2.** A `hexagen-lint`
  that dies before printing its `--json` line (exit 1, nothing readable on
  stdout) is `could-not-run`, not `violations` — it checked nothing. Running
  `arch validate` where no `.architecture/manifest.yaml` can be found from the
  working directory is `could-not-run` too; it used to exit 1 with no JSON line
  at all. In `--json` mode both print the one machine-readable line, with
  `status: "could-not-run"` and exit 2.
- `hexagen sync --check --json` prints one JSON summary line on stdout with keys
  `schemaVersion`, `command`, `status`, `exitCode`, `pending`, `errors`,
  `manifestMissing`, `reason`, and `status` one of `"converged"`,
  `"drift"` or `"could-not-run"`. In this mode every log line — the dry-run
  plan, the generator summary and the total — goes to stderr. Exit codes are
  unchanged: `0` converged, `1` otherwise. `--json` without `--check` is a
  usage error: exit 2 and nothing on stdout.

### `hexagen-lint`

- `--json` lines carry `schemaVersion: 1` as their first key (additive).
- **Co-located test files are outside `node-builtin-in-layer` and
  `npm-package-in-domain`.** From 0.11.0 to 0.14.0 those two rules flagged
  every co-located test file: its `import { it } from "vitest"` and
  `import assert from "node:assert/strict"` are the test harness, not a
  dependency of the domain layer or of the code beside it. Only files under
  `__tests__/` were skipped (and only with
  `test_double_rules.allowed_cross_package_imports: true`), so a project that keeps its tests next to the
  source collected a finding per test file. A file named `*.test.ts`,
  `*.test.tsx`, `*.spec.ts` or `*.spec.tsx` is now exempt from those two
  rules and from no other: cross-package, layer-import and subpath findings
  still apply to it exactly as they do to production code.

## 0.14.0

**Six brownfield plans land as one release, and the piece that was missing is
`hexagen evidence verify`.** Everything before this release could _write_ the
evidence — a signed grant, a hash-chained trace, a contract, a slice — and
nothing read it back. `evidence verify` is the reader: given a git range and the
commits' `.hexagen/` evidence, it finds, after the fact, any change to the slice
or to a grant's paths that no key-anchored trace line accounts for. Around it:
a `--base` ratchet that fails a PR which weakens its own contract, a `closed`
contract rule kind (the default-deny the slice could describe but not express),
`hexagen grant list`, a fourth Trace rule on each line's own timeline, and a CI
gate recipe a client repo can copy.

**Minor, not patch.** Four new commands or command flags, one new contract rule
kind, one new reader rule that can fail a pack, and the generated-project change
below. Generated projects pin `^<engine version>`, so a project scaffolded by
0.13.x stays on 0.13.x until the pin is changed.

### ⚠️ Generated projects: the turbo pin moves, and turbo's agent-guidance block is opted out

turbo 2.11.5 added an `agentGuidance` key — it is in that release's
`schema.json`, and in neither 2.10.0's nor 2.11.0's. From that version on, when
turbo detects an AI agent (`AI_AGENT` / `CLAUDECODE`) it appends a
`<!-- BEGIN:turborepo-agent-rules -->` block to the repo-root `AGENTS.md` on every
repo-scoped command, and re-adds it if removed. In a generated project that edits
a tree the generator owns, and `hexagen sync --check` then reports a dirty file
nobody edited.

- **A new project** gets `"agentGuidance": false` in its root `turbo.json` — on
  the built-in path and on the manifest `turboConfig` path alike. A manifest may
  override it explicitly with `monorepo.turboConfig.agentGuidance`; an
  author-supplied `rootFiles.turbo.template` is a full-file override and stays
  verbatim.
- **The generated `turbo` pin moves from `^2.0.0` to `^2.11.5`.** The key exists
  only from that release on, so the wider range could pair the opt-out with a
  turbo whose schema has no such key.
- **An existing project changes nothing until it re-syncs with `--force-root`.**
  `turbo.json` is a protected root file, so a plain `sync` skips it, present or
  not. **Raise the project's own `turbo` dependency to `^2.11.5` and reinstall
  first** — otherwise the generated `turbo.json` would carry a key an older
  installed turbo does not know. Editing `package.json` yourself is the direct
  route; `--only` takes several paths, so while that file is still exactly what
  hexagen generated, one scoped run can take both:
  `hexagen sync --force-root --only package.json turbo.json` (that rewrites the
  whole `package.json` from the template, so do not use it on a root
  `package.json` you have edited). If the upgrade is not happening now, leave
  `turbo.json` alone until it is: an older turbo has no agent-guidance block to
  write, so there is nothing to opt out of yet.
- hexagen-monaco's own root `turbo.json` and its turbo 1.x dependency are
  untouched; the pin and the key are for generated projects only.

### New commands and flags (`@hexagen-monaco/sync`)

- **`hexagen evidence verify --since <ref> [--until <ref>] --grant <file>…`.** A
  read-only pass that opens no file under `.hexagen/` for writing. It takes the
  slice from `<since>` and the trace, tip and proposals from `<until>` through
  git, so only committed evidence counts and a committed blob cannot change under
  it; it requires `<since>` to be an ancestor of `<until>`. Coverage is a join,
  not a new field: a candidate line covers a path when some
  `.hexagen/proposals/<id>.json` names its `seq` and its grant, and its
  `paths` reproduce that line's `result_digest` — so an edited `paths` breaks the
  digest instead of being believed. Exit 1 names each unaccounted file; exit 2 is
  bad input or unsound evidence — a truncated diff, a trace rewritten since
  `<since>`, a missing or unusable tip, a proposal that does not reproduce its
  line's digest, a grant that does not verify.
  **It requires a recorded tip** (owner-confirmed 2026-10-04): `tip.json` is the
  only thing that binds a line to the engagement key, so a missing tip, one whose
  HMAC does not verify, or one the trace no longer matches — it ends below the
  tip's `seq`, or the line at that `seq` differs — exits 2 before any coverage is
  judged. A line _above_ the tip is not an error: it is unanchored, it covers
  nothing, and a change that only such a line would have covered is reported as
  unaccounted, exit 1. Hence **pack before you verify**. Two limits it states
  itself: it proves an authorized line covering a path exists, not that the line
  is true; and until Trace carries paths itself, a change applied through
  `hexagen_accept_transaction` is unaccounted here, because that writer leaves no
  path list behind (see "Deferred", below).
- **`hexagen contract check --base <ref>`.** The ratchet: it reads
  `.hexagen/contract.json` and `.hexagen/slice.json` **at** `<ref>` with
  `git show` and exits 1 when the tree has made the gate weaker — a
  `knownViolations` entry added, re-pointed or extended, a rule removed, weakened
  or re-kinded, a `closed` rule's `except` added or widened, a severity moved
  `error` → `warn`, a new slice exclude, a slice path removed or narrowed.
  `--allow-growth --reason "<why>"` is the deliberate way through. Detection, not
  a write-time refusal: the change is already committed, so each finding prints as
  `growth: …` with the hash the base was read at.
- **`hexagen grant list`.** A read-only listing of every entry in
  `.hexagen/grants/` — status from the shared `checkGrantWindow`, the signature
  verdict from the key resolved once for the run, `--status` to filter and
  `--json` for the same rows. Every entry becomes a row, never a hidden one: an
  entry that is not a valid grant — a symlink, which is listed and never read, an
  off-allow-list or forbidden name, unparseable JSON, a value that is not a
  grant, a file over the per-file cap, one that vanishes mid-read — is an
  `invalid` row, and any invalid row (like any row `--status` hid, or any
  unverified signature) exits 1. `.hexagen/grants/` now has one enumerator,
  shared with `workbook export`.
- **`contract propose --closed`, and the `closed` contract rule kind.** A
  `{id, kind: closed, except[], severity}` rule has no `from` or `to`: it flags
  any edge from inside the slice to a target that is neither in the slice nor
  under an `except` prefix, and excludes beat excepts. `contract propose --closed`
  proposes one that excepts exactly today's crossing targets — it never widens a
  target, reports the targets it cannot propose, and shell-quotes the command it
  prints. `contract show` warns when a single closed rule's excepts cover every
  package outside the slice, which is a slice that permits everything.

### The trace has a fourth rule

Rule 4 (`traceRuleReasons`, the one implementation `evidence pack` and
`workbook export` share) judges each line against its own timestamps: `ended_at`
at or after `started_at`, every tool call inside that window compared at full
precision, and calls in order. A missing or unparsable `started_at` / `ended_at`
is a reason, not a skip — on a `completed` line and on a denial line alike.
`started_at`/`ended_at` were already carried and shape-checked, and no rule read
them. Both writers already bind one timestamp and pass it as the call's `time`,
`started_at` and `ended_at`, so a trace this kit writes is unaffected; a
hand-edited or third-party trace whose own timestamps contradict is now rejected
rather than packed.

### A CI gate for client repos

`docs/ci/brownfield-gate.yml` is a complete example workflow for a repo that
holds only `.hexagen/` and no manifest — step 0 (the inputs are tracked), step 1
`observe`, step 2 `slice check` as a non-blocking drift report, step 3
`contract check --base` against a pinned PR base with a first-PR bootstrap, step
4 `evidence pack`, step 4b `evidence verify`. Every step prints
`step <n> exit <code>` and the job stops at the first non-zero one except step 2.
Step 4 is the whole-trace gate — every line of the committed trace is checked,
chain, line shape, Rules 1 to 4 and the cited grants — and the bundle it writes
is discarded, so a green run keeps none: the client reproduces one by re-running
`hexagen evidence pack` over the committed trace, which is the same HMAC'd,
re-checkable-with-the-engagement-key judgement step 4 makes (no command takes a
saved zip yet). The one `EDIT SPOT` is `HEXAGEN_VERSION`, and steps 3 and 4b make
**0.14.0 the minimum**, because they are the commands this release ships. The
recipe that explains the gate is `docs/ci/brownfield-gate-recipe.md`, and
`packages/sync/__tests__/contract/brownfield-gate.contract.test.ts` executes that
workflow's own step scripts against the built CLI on a fixture client repo, so
the two cannot drift apart.

### Also in this release

- **`contract propose` (without `--closed`) shell-quotes its `add-rule` lines**
  (#763), with the same helper `--closed` uses, so a slice path containing a
  space or a `;` no longer splits or runs anything when the printed command is
  pasted.
- The sync README documents every Field Kit command merged in #753–#760, each
  checked against the merged code and the built CLI, and `docs/kernel/GRANT.md`
  now names `hexagen_propose_patch` as the Field Kit adapter that exists today
  rather than describing it as a future one.
- `docs/kernel/TRACE.md` specifies `evidence verify` command by command, and
  `GRANT.md` drops the unused `extraPaths`.
- Test-only: the web workbench's integration waits are deterministic again
  (#723/#752), which also fixed four bugs in `useStagedGenerationStream` found
  while chasing the race. Neither change touches a published package.

**Deferred: 1B, the Option A follow-on.** Option A would add an optional
`paths: string[]` to each `tool_calls[]` record inside the hash chain, so a
change applied through `hexagen_accept_transaction` becomes accountable too. It
is a schema change plus a port and adapter change, and the owner chose Option D
first (read the paths back from the proposal metadata the writer already leaves
beside the line), so 1B has not started and does not exist until Option A is
chosen.

`@hexagen-monaco/arch-linter` is re-published at the same version for the
co-release. It has no functional change in this release.

## 0.13.0

**The brownfield workbook CLI.** `hexagen` can now work inside an existing client
repository without generating anything. It observes what the repo actually
contains, lets you draw a slice and a contract over it, issues a signed grant
that bounds an agent to that slice, records what the agent did in a
hash-chained trace, and packs the result into one evidence bundle. Everything it
writes lives in a `.hexagen/` sidecar that is git-excluded by default. Nothing
reaches the client's history unless you stage it explicitly.

**Minor, not patch.** New commands, plus the generated-project change below.
Generated projects pin `^<engine version>`, so a project scaffolded by 0.12.x
stays on 0.12.x until the pin is changed.

### ⚠️ `hexagen sync` now emits a Prettier config

Generated projects get a root Prettier config (#684), registered as a protected
file, so a re-sync does not overwrite a hand-edited copy. Before this, a
generated project had a `format` script but no config, so its first format run
reformatted everything to Prettier's defaults. **A new project** gets the file
at generation. **An existing project does not:** `.prettierrc.json` is a
protected root file, so a plain `sync` skips it (`skipped (root protected, use
--force-root)`) even when it is absent. To add it, run `hexagen sync
--force-root --only .prettierrc.json`. `--only` limits the forced write to
that one file, so no other protected root file is overwritten. The emitted format glob no longer includes `md`.

### New commands (`@hexagen-monaco/sync`)

- **`hexagen observe`.** A read-only scan of a client repo. It records the
  packages, the cross-package import edges and the unresolved imports, in the
  repo's own names, with no invented layers or types (#727, #731). It writes
  `.hexagen/observed.json` only with `--out … --yes`.
- **`hexagen slice init|show|check` and `hexagen contract add-rule|check`.** These
  draw the slice an engagement may touch and the `forbid` / `allow-only` rules
  between path prefixes. `check` is fail-closed: an incomplete scan never
  reports clean (#734).
- **`hexagen grant key init|issue|show|check|revoke`.** These manage the
  engagement key and HMAC-signed grants that bound an agent's tools, paths,
  mode and expiry (#711, #729, #732, #735). The key stays under `~/.hexagen/keys/`,
  outside the repo.
- **`hexagen evidence pack`.** It verifies the hash-chained trace against the
  grants and writes a signed evidence zip (#733).
- **`hexagen workbook export`.** It writes the whole workbook (observed report,
  slice, contract, grants, proposals and evidence) as one HMAC-indexed bundle
  for the browser viewer. `--stage` is the only path into client history: it
  stages the exact pinned bytes and never commits (#739).

### Also in this release

- **The MCP server's `hexagen_propose_patch`** (in the monorepo; the MCP
  server is not published to npm). It writes propose-only patches
  under `.hexagen/proposals/`, bounded by the grant and the slice. You apply
  them yourself with `git apply -p1` (#738).
- **The contract rule semantics moved into the shared kernel,** so the CLI and
  the web viewer judge edges with one implementation (#743). Behaviour is
  unchanged with one exception: a `knownViolations[].expires` value that is not
  a real calendar date (for example `2026-02-30`) is now rejected when the
  contract is parsed. `hexagen contract check` still exits 2 on it, as before;
  the error now comes from the schema and still names the entry and the date.

`@hexagen-monaco/arch-linter` is re-published at the same version for the
co-release. It has no functional change in this release; only two findings documents were added to its tree.

## 0.12.1

**Patch. `@hexagen-monaco/arch-linter` could not analyse a single file on
Windows.** If you run `hexagen-lint` on Windows, 0.12.0 and earlier exit 2 with
`NOTHING WAS CHECKED for module '<name>' … 0 source files remain` on every run.
Upgrade.

### The defect

The linter compared two path conventions that never match on Windows:
`ts-morph` returns TypeScript's form — forward slashes on **every** platform —
while the module root came from `path.join` / `path.resolve` and is
backslashed on Windows. The prefix test therefore matched nothing, every module
scanned zero files, and the run aborted.

Nothing was mis-reported as clean: the fail-closed vacuity guard refused to
call an empty scan a pass, which is why the failure is loud. But the tool was
unusable on Windows, and CI could not see it because the suites that exercise
the CLI were skipped on that platform.

macOS and Linux are unaffected — the two conventions coincide there, which is
why this survived since the affected call site was introduced.

### Also in this release

- The Windows CI leg now runs the linter's CLI suites (they were skipped with
  no recorded reason). Eleven suites were re-enabled; the twelfth keeps a skip
  that now states what is genuinely POSIX-bound.
- Two arch-linter tests asserted only that a diagnostic was _absent_, which a
  zero-file run satisfies. They now assert a non-zero files-scanned count
  first, so they fail on exactly the defect above.

No API, CLI-flag, or output-format changes. `@hexagen-monaco/sync` is
re-published at the same version for the co-release; it has no functional
change in this patch.

## 0.12.0

Everything `hexagen scan` and the brownfield import flow need from the
published CLI. **0.11.0 on npm has no `scan` command**; the production web
app has been running it from the monorepo checkout (D-P1, #616) rather than
from the registry. This release closes that gap.

**Minor, not patch**, for the same reason 0.11.0 was: a caret range on `0.11.x`
would otherwise pull the two behaviour changes below into every generated
project on its next install. Generated projects pin `^<engine version>`; a
project scaffolded by 0.11.x stays on 0.11.x until the pin is changed.

### ⚠️ A project that passed the linter on 0.11.0 can fail on 0.12.0

`hexagen-lint` now enforces **context-declaration accuracy** (#621, ADR-0057):
every port and adapter a `context.yaml` declares must name a symbol the code
actually exports. Declarations were prose before — nothing read them. The
direction is one-way by decision: a _declared_ element that resolves to
nothing is a violation; an exported symbol the registry does not name reports
nothing. Run `hexagen-lint` before bumping the pin; the fix is either to
correct the declaration or to delete it.

### ⚠️ `hexagen sync` no longer emits unused layer folders

A configured layer directory is created only when the bounded-context YAML
lists real content for it — entities, ports, adapters, use-cases, factories
(#554, HEX-025). Missing `layers:`, empty objects and empty lists emit
nothing. Existing projects are unaffected on disk (sync does not delete), but
a `sync --check` that previously reported dozens of `created` layer ops now
reports none. The six `@generated` empty `export {};` barrels in
`core-domain` and `runtime` are gone from the reference tree (#548).

### `hexagen scan` — brownfield import in one command (new)

```text
hexagen scan [--root <path>] [--yes] [--dry-run] [--force]
             [--skip-bootstrap] [--no-report] [--handoff] [--handoff-out <path>]
```

Composes adopt → bootstrap → lint → report (#557). Refuses to write without
`--yes`; `--dry-run` prints the proposed layout and writes nothing. Exit codes
keep the 0 / 1 / 2 contract (clean / findings / could-not-run).

- **Machine-readable envelope** on the final stdout line, after the human
  output, on success _and_ failure — a consumer learns _why_ a scan could not
  run instead of inferring it from an exit code (#577; schema in
  `@hexagen/shared`, versioned, with a golden fixture, #569).
- The envelope carries the **`hexagen-lint --json` findings and the scanned
  file count** (#597). `introduced` / `baselineGrowth` are deliberately
  absent: the linter fills them only under `--pr-diff`, which a first import
  cannot have.
- `--handoff` writes the **Tier-A upload zip** the hosted import route
  ingests; `--handoff-out` names the path (#588). `--handoff` with
  `--no-report` or `--dry-run` is refused before any write.
- `hexagen-report.md` is what `report` actually writes; the envelope names it
  and carries its markdown directly (#577 — the old probe list named three
  files that were never produced).

### `hexagen-lint`

- Every human-readable run prints
  `Ratchet: N suppressed / M stale / K fresh (<baseline>)`, including zeros
  (#537). `--json` is unchanged.
- Context-declaration check, as above (#621).

### `hexagen arch refactor`

Reports a named warning — `Could not parse <path> (syntactic); impact for
this file is incomplete` — instead of a silent, confident result when a file
that mentions the target symbol cannot be parsed (#538). Semantic errors are
excluded so consumer trees do not flood the channel.

### Fixes

- **Probe parity** across adopt, bootstrap `--dry-run` and scan (#561): a
  dangling `layout.yaml` / manifest symlink is an _existing_ path (it blocks
  overwrite without `--force`), `EACCES` propagates instead of reading as
  "absent", and bootstrap `--dry-run` runs the overwrite guard _before_
  reporting `Would write:`.
- `MigrateManifestUseCase` no longer imports `node:util` from the domain
  layer (#550); `template-engine` domain no longer imports `node:path` (#545).

### License text

The `LICENSE` file inside the `@hexagen-monaco/sync` tarball was a copy of
the root platform licence whose preamble described sync as a _wedge_ package
"licensed separately" — while being that file. The preamble now states what
ADR-0066 decided: sync is platform (Source-Available Evaluation License);
`@hexagen-monaco/arch-linter` is the only wedge (FSL-1.1-Apache-2.0, SPDX
`FSL-1.1-ALv2`). **No licence terms change**; only the description of which
package is under which terms. ADR-0061 is marked superseded by ADR-0066
(#627, #629).

## 0.11.0

Prepared as 0.10.0 in #485; **never tagged or published**. Shipped as **0.11.0**
so the number matches the tree that also carries the post-#485 FDE, adopt, and
bootstrap work. There is no `@hexagen-monaco/sync@0.10.0` on npm.

**Read the first two sections before upgrading.** This is a **minor**, not a
patch, and deliberately so: under 0.x semver a caret range resolves
`^0.9.0` → `>=0.9.0 <0.10.0`, so a 0.9.x patch would have pushed every change
below into every already-generated project automatically on its next install.
The minor is the fence. Generated projects pin `^<engine version>` for both
packages, so a project scaffolded by 0.9.x stays on 0.9.x until someone
changes that pin on purpose.

### License boundary (ADR-0061, ADR-0066)

Already-published tarballs of `@hexagen-monaco/sync` and
`@hexagen-monaco/arch-linter` at **≤0.9.0** remain under the Source-Available
Evaluation License **forever**.

**Published `0.11.0` tarballs (what `npm view` serves today):**
`@hexagen-monaco/arch-linter@0.11.0` `license` is `FSL-1.1-ALv2`
(FSL-1.1-Apache-2.0 family);
`@hexagen-monaco/sync@0.11.0` `license` is `UNLICENSED` (Source-Available
Evaluation License, ADR-0066). This changelog edit does not change either
published tarball.

Later source-tree edits follow the same split unless a later release notes
otherwise.

### ⚠️ Node 20 is no longer supported

`engines.node` moves from `>=20` to **`>=22.7.0`** for **both** packages
(ADR-0052 — the published floor tracks the repo's own toolchain floor rather
than trailing it). Installing on Node 20 now produces an `EBADENGINE`
warning, and the bundles are built against, and only tested on, Node ≥ 22.7.
**If you are on Node 20, stay on 0.9.x or upgrade Node first.**

### ⚠️ `hexagen-lint` gains three new rule classes

`@hexagen-monaco/arch-linter` grows a **layer-purity** policy (ADR-0054 §2),
covering three holes the previous layer check structurally could not see —
its finding was gated on the import resolving to an in-project source file, so
none of these ever produced output:

- **`cross-layer-relative-import`** — a specifier starting with `.` or `/` used
  to be treated as "relative import within the same package → allowed", so
  `domain/x.ts` importing `../infrastructure/db.js` went uninspected.
- **`node-builtin-in-layer`** — `node:fs` in a domain or application layer
  resolves to no source file, so it was invisible.
- **`npm-package-in-domain`** — a bare package specifier resolves into
  `node_modules` (excluded from the walk) or nowhere, likewise invisible. This
  class reads a declarative `domain_package_allowlist` from
  `linter-config.yaml`; **generated projects get an empty allowlist by
  default** (ADR-0054 §4), so a project that needs an exception must state it.

### FDE kit

Not in the published 0.9.0 tarball. 0.9.0 does not have these commands or
flags.

- `hexagen report` / `hexagen report --handoff` — HTML/Markdown engagement
  artifact (context map, drift vs baseline, git ratchet trend, suppression
  ledger) and a zip of report + manifest + layout + baseline + ledger.
- `hexagen-lint --ratchet --pr-diff` — per-PR violation comment (silent when
  clean), rename-aware identity remapping, machine-enforced baseline growth.
- Baseline entries accept optional `reason` and `expires` (`YYYY-MM-DD`);
  unknown fields are rejected; expired suppressions fail the gate.
- Composite action `.github/actions/hexagen-conformance` wraps the linter
  ratchet + `sync --check`. Generated projects vendor that action.

**A project that passed the linter on 0.9.x can therefore fail on 0.11.0** —
in `hexagen-lint` directly, in the `architectural-integrity` CI workflow, and
in `hexagen sync`, which runs the linter for you. The findings are real (they
were always violations; the linter simply could not see them), so the fix is
the code or a declared allowlist entry, not a downgrade.

### Removed from the `@hexagen-monaco/sync` root barrel

The supported contract of this package is the **`hexagen` binary** —
`@hexagen-monaco/sync`'s root barrel is **provisional under 0.x**, and this
release trims it to what a consumer can legitimately drive (ADR-0056). Every
withdrawn name is listed here, by name, because that is what the ADR obliges a
removal to do:

- **`InMemoryConfigDouble`** — a test double. Shipping a fake as public API
  invited consumers to build against a fixture.
- **`YamlConfigAdapter`** — an infrastructure adapter. Consumers drive
  configuration through the CLI; constructing the adapter directly reaches past
  the port.
- The six `fs-utils` names — **`protectedFiles`**, **`isGeneratedFile`**,
  **`isProtectedRoot`**, **`isInScope`**, **`safeWriteFileAtomic`**,
  **`safeWriteFile`**. These are the engine's internal write plumbing; their
  safety invariants (scope filter, protected-root guard, generated-marker
  check) only hold inside a `SyncConfig`-shaped run.

Everything else the barrel exported in 0.9.0 is unchanged — including
`SyncEngine`, `Manifest`, `SyncConfig`, the `application/ports/out` types, and
the `manifest-service` functions. `__tests__/contract/public-surface.contract.test.ts`
now snapshots the full set, so the next removal is a deliberate red-then-green
edit rather than a judgement call.

### Other published-manifest changes

- **`ts-morph` `^22.0.0` → `^27.0.2`** in `@hexagen-monaco/sync` (a major).
  ts-morph bundles its own TypeScript, so the bundled compiler moves
  **5.4.2 → 5.9.2**. `@hexagen-monaco/arch-linter` was already on `^27.0.2`;
  this brings the two packages onto one ts-morph line.
- **`hexagen-lint`'s bin target moves** from `dist/index.js` to `dist/cli.js`
  (GOD-002 split: `dist/index.js` is now the side-effect-free library barrel
  and must not be exec'd). The `hexagen-lint` command itself is unchanged.
- **`js-yaml` `^4.1.0` → `^4.1.1`** in both packages.

### Also in this cycle

The linter gains an opt-in **ratchet baseline** (`ratchet-baseline.ts`) and
**optional YAML config** loading, so a project can adopt a stricter posture
incrementally instead of in one jump — see ADR-0054.

- **`hexagen adopt` / `hexagen bootstrap`** (#529, #533) — assisted brownfield
  adoption and greenfield bootstrap. The published CLI registers `bootstrap`
  once, via `program.addCommand(bootstrapCommander)`.
- **FDE kit wiring** (#530) — `hexagen report` / `--handoff`,
  `hexagen-lint --ratchet --pr-diff`, and the vendored
  `.github/actions/hexagen-conformance` composite action.
- **arch-linter CLI harden** (#533) — missing declared module dirs skip (DoD
  for generated repos); unscoped name collisions are workspace imports only
  when the resolved path is one; ignore-only modules still fail vacuity.

## 0.9.0

Lock-step version bump — **no functional changes** to `@hexagen-monaco/sync`
or `@hexagen-monaco/arch-linter` this cycle. The release carries a large
web-app cycle that ships via the VPS deploy (not npm):

- **AI governance chat on the accept view** (#388, #391–#402): a chat panel on
  the project-accept view that explains governance findings and applies
  AI-suggested manifest fixes, plus the generator fixes that arc surfaced —
  shared-kernel exemption from the minimum-interface contract, adapter→port
  implements re-inference on import (phantom R04/R05), deterministic R01
  auto-resolve, and a single-ownership advisory for ports shared across
  contexts.
- **Import hardening** (#407–#411): generated manifests are guaranteed to
  parse on the accept screen, the generating step summarizes success-first,
  the Hexagen `contexts:` manifest dialect imports deterministically, a corpus
  regression harness adds crash-proofing and truncation detection, and
  dialect-declared bindings/descriptions are honored on import (alvaro-ai RCA).
- **Project planning layers** (#403–#405, #414–#416, ADR-0045): projects gain
  a provenance layer stack — brainstorm/decisions capture at import-accept,
  provenance links from a manifest back to its planning session, turn
  splitting, LLM decisions extraction, and interactive in-app brainstorm
  sessions v1 (proposer⇄critic loop with convergence detection and a
  finalize→import handoff).

## 0.8.1

Generated-project **app scaffolding** gains real, build-verified starter
templates for seven more frameworks, generated Vue apps lint their SFCs, and
generated projects scaffold their tests on Vitest. No functional changes to
`@hexagen-monaco/arch-linter` (lock-step bump).

### Sync engine (`@hexagen-monaco/sync`)

- **Real app framework templates.** `hexagen sync` now emits proper starter apps
  for **Express, NestJS, Serverless (AWS Lambda), Vue, React Router, Remix, and
  Angular**. Previously only Nitro and Next.js were real — every other wizard
  framework selection silently fell back to a bare plain-TypeScript app. Each
  scaffold is minimal-but-real: framework `package.json`, `tsconfig`, entry
  point, and any required config files (e.g. `angular.json`, `vite.config.ts`,
  `serverless.yml`).
- **Build-verified end-to-end.** Every framework scaffold was generated and run
  through `npm install` + its own typecheck **and full build** (`tsc` /
  `nest build` / `nitro build` / `vite build` / `ng build` / `next build` /
  `remix vite:build`). Fixes from that pass:
  - Remix is pinned to the **React 18** line its v2 peer dependencies require (a
    React 19 pin failed `npm install` with `ERESOLVE`).
  - Next.js scaffolds gain a root `app/layout.tsx`, a Next-shaped `tsconfig`
    (`noEmit`, `jsx: "preserve"`, `.next/types` in `include`), and the
    `@types/react` / `@types/react-dom` its `tsc --noEmit` needs.
  - Angular's `tsconfig` pins its own `rootDir` / `composite` so it doesn't
    inherit incompatible monorepo-base settings.
  - Every generated app now ships the `@eslint/js` + `typescript-eslint`
    packages its `eslint.config.js` imports, so `npm run lint` actually runs.
- **Vue SFC linting.** A generated Vue app's `eslint.config.js` is now Vue-aware
  (eslint-plugin-vue flat config + a `vue-eslint-parser` → TypeScript-parser
  handoff), so it lints `.vue` single-file components instead of erroring.
- **Vitest test scaffolding (ADR-0044).** Generated projects scaffold their
  tests on Vitest: the `--with-tests` path emits a per-package `vitest.config.ts`
  (with a `dist/**` exclude), a `test` script, and a `vitest` devDependency, and
  `hexagen add` emits test scaffolds only when `--with-tests` is passed.

### Architecture linter (`@hexagen-monaco/arch-linter`)

No functional changes — lock-step version bump.

## 0.8.0

Lock-step version bump — **no functional changes** to `@hexagen-monaco/sync` or
`@hexagen-monaco/arch-linter` this cycle. The release carries web-app work that
ships via the VPS deploy (not npm): free-tier **daily quotas** (per-anonymous-
session generation/chat caps on a durable SQLite store) and the
`tencent/hy3-preview` chat model.

## 0.7.1

The sync-toolchain remediation **Wave C** plus its review fix-forwards. All
changes are backward-compatible for existing projects; the one consumer-visible
note is the `schemaVersion` skew below.

### Sync engine (`@hexagen-monaco/sync`)

- **Manifest `schemaVersion` gate + `hexagen manifest migrate`** (RCA #6). The
  root manifest can carry a `schemaVersion`; a newer-than-supported manifest now
  fails with a guided "upgrade the toolchain" message **before** the strict
  parse, instead of a misleading "unrecognized key". `hexagen manifest migrate`
  stamps/forwards it without touching a single comment.
- **Leaf `.gitkeep` in empty layer directories** (RCA, consumer-CI). Git can't
  track an empty directory, so a freshly-scaffolded layer skeleton drifted on a
  fresh checkout (`sync --check` reported phantom directory creates). The
  generator now emits a `.gitkeep` in each leaf layer dir.
- **cwd-first workspace-root resolution** (RCA #7). The CLI now resolves the
  workspace from your current directory first, then the install location —
  fixing global/`npx` installs, which previously walked a cache directory and
  failed with a terse error. The exhausted-probes error now names the probes and
  the npx/global footgun.
- **`sync --check` fails on a missing manifest** (B1). The drift gate previously
  synthesized an empty manifest and exited 0 — green-lighting a tree it never
  measured. It now exits non-zero with a clear message; plain `--dry-run` keeps
  its empty-manifest preview tolerance.
- **Loadable ownership registry** (RCA #9). The generated
  `generator.config.yaml` ownership block no longer emits duplicate YAML mapping
  keys when two contexts share a port/adapter name (it was unloadable by strict
  parsers); names contested across contexts get context-qualified keys, and
  YAML-hostile context names are safely quoted on both key and value sides.
- **Truthful scaffold governance docs** (RCA #9). `AGENTS.md`, the observability
  logging spec, and the env-setup sidecar now assert only what the scaffold
  actually installs.
- Clearer `findWorkspaceRoot` errors: a `package.json` that exists but can't be
  read/parsed is now surfaced instead of misreported as "no workspaces array".

### Arch-linter (`@hexagen-monaco/arch-linter`)

- **Cross-context imports honor the manifest's `depends_on`** (ADR-0043, RCA
  #8). A dependency declared in `manifest.yaml` now legalizes the import with no
  `linter-config.yaml` edit. Contexts typed `shared-kernel` are importable from
  anywhere; `cannot_import` remains the explicit per-edge veto. The change is
  strictly loosening — no project gets _new_ violations.
- Success/relay messages now name exactly what was checked, instead of the
  blanket "compliant with manifest.yaml".

### Upgrade note

Older _published_ CLIs/linters predate `schemaVersion` and will strict-reject a
manifest that carries it. Only newly-scaffolded projects (whose pins are ≥ the
writer) and explicitly-migrated projects get the stamp; nothing existing is
rewritten without running `hexagen manifest migrate`.

## 0.7.0

Sync-toolchain Waves A+B: truthful sync counts, the `sync --check` drift gate,
single-owner barrel generation, and the rollback journal.
