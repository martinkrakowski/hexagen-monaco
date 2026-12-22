# What a green check means

**Hexagen checks structure, not behaviour.** A green check says that the code is arranged the way the
project's own manifest and rule files say it should be. It does not say that the code works.

This page is about the two checks a generated project runs in CI. The generated gate runs both
([source](../packages/project-generation/src/domain/conformance-gate-files.ts)):

- the **architecture check**: `yarn lint:arch`, or `hexagen-lint` directly;
- the **sync check**: `yarn sync:check`.

A client repository without a manifest uses a different gate. Its limits are in
[What this recipe does not do](ci/brownfield-gate-recipe.md#what-this-recipe-does-not-do).

## What it guarantees

| When this is green         | It means                                                                                                                           | Source                                                                                                                                                                            |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture check, exit 0 | The linter ran to the end, scanned at least one source file, and its rules reported nothing that is not in the committed baseline. | [Exit codes](../tools/arch-linter/README.md#exit-codes), [the ratchet baseline](../tools/arch-linter/README.md#the-ratchet-baseline)                                              |
| Sync check, exit 0         | A plain `hexagen sync`, with the same version and manifest, would create, update or delete no generated file.                      | [Machine-readable output](../packages/sync/README.md#machine-readable-output), [ADR-0026](../.architecture/decisions/ADR-0026-sync-generator-safety-hand-written-preservation.md) |

The architecture rules are listed under
[What it checks](../tools/arch-linter/README.md#what-it-checks) and
[Layer purity](../tools/arch-linter/README.md#layer-purity). Two more apply: an application in-port may not
accept `unknown` ([changelog, 0.17.0](../CHANGELOG.md#0170)), and a cross-context link declared in the manifest
must have its transport port files
([source](../tools/arch-linter/src/required-communication-violation.ts)).

A check that could not run is not green. The architecture check then exits 2, and the sync check exits 1
with `could-not-run` in its JSON line
([ADR-0072](../.architecture/decisions/ADR-0072-consumer-contract-identity-machine-output-exit-codes.md)).

## What it trusts

The checks compare the code with these files. They do not judge whether the files are right; that is the
job of whoever reviews a change to them.

- **The manifest.** An import that `depends_on` allows is legal, and a context that calls itself
  `shared-kernel` may be imported from everywhere. The backstop is manifest review, not the linter
  ([ADR-0043](../.architecture/decisions/ADR-0043-linter-honors-manifest-depends-on.md)).
- **The rule files** in `.architecture/invariants/`: layer rules, whitelist, package rules and the
  allow-list for npm packages in the domain. A missing file means built-in defaults and a warning; a
  broken one stops the run
  ([Required project files](../tools/arch-linter/README.md#required-project-files)).
- **The baseline.** A finding recorded in it is accepted and does not fail the check, unless its entry has
  expired
  ([The ratchet baseline](../tools/arch-linter/README.md#the-ratchet-baseline)).
- **The TypeScript configuration.** It decides which sources the linter resolves
  ([What it checks](../tools/arch-linter/README.md#what-it-checks)).

## What it does not check

- **Behaviour and quality.** The gate asserts that the project still matches its own manifest. Tests,
  coverage and formatting are separate
  ([Gates for generated projects, F2](planning/gates-for-generated-projects.md)).
- **What the other check covers.** The sync check does not run the linter, so you need both
  ([ADR-0054](../.architecture/decisions/ADR-0054-arch-lint-enforcement-posture-ratchet-and-layer-coverage.md)).
- **Hand-written files that differ from a generator's template.** Sync keeps them and does not count them as
  drift ([ADR-0026](../.architecture/decisions/ADR-0026-sync-generator-safety-hand-written-preservation.md)).
- **npm packages in the application layer.** They are unrestricted on purpose
  ([Layer purity](../tools/arch-linter/README.md#layer-purity)).
- **Test files, in part.** `*.test.ts` and `*.spec.ts` files are exempt from the Node built-in and npm package
  rules. Files under `__tests__/` are skipped by every import check when `test_double_rules` allows it
  ([Layer purity](../tools/arch-linter/README.md#layer-purity)).
- **Whether the manifest lists every port and adapter.** An unlisted one is not a defect
  ([ADR-0057](../.architecture/decisions/ADR-0057-manifest-layer-lists-are-a-curated-ownership-registry.md)).
  Whether a listed one exists is checked only when a project opts in
  ([Context-declaration accuracy](../tools/arch-linter/README.md#context-declaration-accuracy)).

## Known limits

These are the [findings records](planning/findings-store.md) that are not fixed. A test fails when a record is
missing here, or when one listed here has been fixed.

About the checks:

- [Applications are outside the linter's scope](../tools/arch-linter/findings/0001-layer-rules-skip-apps.md).
  The linter reads bounded contexts, not `apps/`. Decided, will not change.
- [A context whose directory does not exist is skipped without a message](../tools/arch-linter/findings/0002-missing-root-skips-silently.md).
  Compare the scanned-file count with the manifest after renaming a context. Open.

About the content of templates, not about the checks:

- [`agents-md`: the session log grows without a bound](../packages/template-engine/templates/agents-md/findings/0001-session-log-grows-unbounded.md).
  Open.
- [`ci-github-actions`: GitHub's stock runners have no zsh](../packages/template-engine/templates/ci-github-actions/findings/0001-ci-runners-have-no-zsh.md).
  Open.
