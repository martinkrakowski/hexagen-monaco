# @hexagen-monaco/arch-linter

> Architecture linter for Hexagen-Monaco projects — validates your
> `.architecture/manifest.yaml` and enforces Hexagonal-architecture boundaries
> across a generated monorepo.

`@hexagen-monaco/arch-linter` is the companion linter to
[`@hexagen-monaco/sync`](https://www.npmjs.com/package/@hexagen-monaco/sync).
Where `sync` _generates_ the architecture, the linter _guards_ it: it parses
your TypeScript with [`ts-morph`](https://ts-morph.com/) and fails when an
import crosses a layer or context boundary the manifest forbids.

---

## Installation

```bash
npm install --save-dev @hexagen-monaco/arch-linter
# or
yarn add --dev @hexagen-monaco/arch-linter
```

It installs a single binary, `hexagen-lint`.

Installing `@hexagen-monaco/sync` also installs this package at the same version.
Declare it yourself to run `hexagen-lint` from your own scripts.

---

## Usage

Run it from anywhere inside a Hexagen-Monaco project:

```bash
npx hexagen-lint
```

The linter discovers the project root by walking up from the current directory
to the nearest `.architecture/manifest.yaml`. You can override that:

```bash
# Point at a specific project root
npx hexagen-lint --root ./path/to/project

# ...or via an environment variable
HEXAGEN_ROOT=./path/to/project npx hexagen-lint

# Validate against a specific manifest file
npx hexagen-lint --manifest ./.architecture/manifest.yaml

# Use a baseline file other than .architecture/arch-lint-baseline.json.
# A relative path resolves from the project root (--root/HEXAGEN_ROOT), not the
# current directory, so this names the same file wherever the run starts from.
npx hexagen-lint --baseline ./ci/arch-lint-baseline.json

# (Re)write the baseline from the current run instead of enforcing against it
npx hexagen-lint --update-baseline

# Explicit ratchet (the default when a baseline file is present).
# 0.11.0 contract — not on the published 0.9.0 tarball:
#   --pr-diff           only this PR's new findings vs the base-branch baseline
#   --base-ref <ref>    git ref for --pr-diff (or GITHUB_BASE_REF); a branch, or a full commit hash
#   --fail-on-loosened  with --pr-diff: exit 1 when the change loosens its own rules
#   --staged            only findings on git-staged files (a partial check, no verdict)
#   --json              one machine-readable JSON line on stdout (schemaVersion 1)
#   --comment-file PATH write a PR comment body (empty when clean)
npx hexagen-lint --ratchet --pr-diff

# What the verdict rests on: the counts are always printed, this lists the entries
npx hexagen-lint --assumptions

# Fail (exit 1) when an assumption a project can fix does not hold
npx hexagen-lint --strict-assumptions

# Read nothing outside the project root; `hexagen scan` uses this
npx hexagen-lint --contained
```

Each baseline entry may carry optional `reason` and `expires` (`YYYY-MM-DD`).
Unknown fields are a parse error. An expired suppression fails the gate.

It exits non-zero on violations, so it drops straight into CI:

```yaml
- run: npx hexagen-lint
```

### Exit codes

| Code | Meaning                                                                  |
| ---- | ------------------------------------------------------------------------ |
| `0`  | Ran to completion; the tree is compliant (the run names what it checked) |
| `1`  | Ran to completion; found violations that are not in the baseline         |
| `2`  | **Could not run** — nothing was checked, so trust nothing                |

`2` covers every fail-closed abort: no project root, a missing or unloadable
manifest, a `layer-rules.yaml` / `linter-config.yaml` / baseline that exists but
will not parse, a `--baseline` with no value, and — via the `yarn lint:arch`
launcher in this repo (`bin/lint-arch.mjs`) — an unbuilt linter. It is a separate
code from `1` on purpose: a caller that cannot tell "the gate found problems"
from "the gate never ran" is one reordered build step away from a green check
over an empty run.

With `--json`, stdout carries exactly one JSON line with these keys, in this
order: `schemaVersion`, `fresh`, `baselined`, `stale`, `expired`, `introduced`,
`baselineGrowth`, `filesScanned`, `assumptions`, `rulesLoosened`, `importForms`. On exit `2` (could not run) no JSON line is
printed. `schemaVersion` changes only when a key is removed or changes type;
additive keys keep the version unchanged.

If you also use `@hexagen-monaco/sync`, `hexagen sync` runs the linter for you —
invoking `hexagen-lint` directly is for standalone or CI checks.

### Rules loosened

A run judges the tree by the rules as they are now, so a change that edits the
rules is judged by its own edit. Under `--pr-diff` the linter also compares the
rules with the base ref and lists what they permit that the base's did not:

| `kind`            | Reported when                                                                                                                                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allow-list`      | An entry was added to `global_whitelist`, `package_rules`, `domain_package_allowlist`, `application_package_allowlist`, `source_outside_layers_allowlist`, a convention's consumers or the marker exclusions, or was widened |
| `edge-permitted`  | A context gained a `depends_on` target, a context became a shared kernel, or a layer's `allowed_imports` grew                                                                                                                |
| `rule-off`        | An opt-in rule, a convention, a `cannot_import` or a required transport was dropped, a directory left the domain or application layer, or `layout.yaml` took files from `source-outside-layers`                              |
| `path-excluded`   | An `ignore` pattern was added, or a context left the manifest or moved while its directory is still there                                                                                                                    |
| `baseline-growth` | A baseline entry was added, or its expiry was moved later or dropped                                                                                                                                                         |

These are not violations and do not change the exit code; a new dependency is
ordinary work. They are warnings, a section of the `--comment-file` body, and
`rulesLoosened: { compared, reason, entries }` on the `--json` line, each entry
with `kind`, `source`, `subject` and `change`. `compared: false` means the
rule files were not compared, and `reason` says why; baseline entries may still be
listed. `--fail-on-loosened` exits `1` when the list is not empty.

A base rule file that cannot be read or parsed, or is a link that cannot be
followed, is a warning and `compared: false`, so the change that repairs it can
pass. With `--fail-on-loosened` it exits `2`. A base with no manifest had no rules
to loosen and passes either way. A base ref that git cannot resolve exits `2` in
both cases, as `--pr-diff` always has.

Entries are compared by effect: reordering, tightening, or moving a grant from
one list to another reports nothing. Two things are outside the comparison:
`tsconfig` path mappings, and keys no rule reads. The comparison is with the tip
of the base ref, so a branch that is behind a base whose rules were tightened
shows the difference until it is updated.

`classifyRulesLoosened` and `classifyBaselineLoosened` are exported for callers
that already hold both rule sets.

### What a verdict rests on

Every run prints one `Assumptions:` line with counts, zeros included, and
`--json` carries the entries under `assumptions`:

| Key                  | What it holds                                                                                                                |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `coverage`           | `full`, or `partial` under `--staged`                                                                                        |
| `summary`            | The counts on the `Assumptions:` line, without its closing hint                                                              |
| `baseRef`            | `{ compared, ref }`. With `compared: false`, empty `introduced` / `baselineGrowth` arrays mean "not compared", not "none"    |
| `baselineAccepted`   | Baseline entries that suppressed a finding in this run, with their `reason` and `expires`                                    |
| `allowListEntries`   | Every exception `linter-config.yaml` puts in force                                                                           |
| `rulesOff`           | Opt-in rules that are off, and the config that turns each on                                                                 |
| `rulesInactive`      | Rules that cannot report anything under the settings in force, and which settings those are                                  |
| `ruleFilesMissing`   | `layer-rules.yaml` / `linter-config.yaml` when absent, and what applies instead                                              |
| `unknownConfigKeys`  | Keys in `linter-config.yaml` no rule reads: a typo, or a key at the wrong indent                                             |
| `moduleRootsMissing` | Modules the manifest declares whose root directory was not found, with the path that was looked for. Also a warning          |
| `modulesSkipped`     | Checks that did not run for one module, and why                                                                              |
| `ignoredPaths`       | `layout.yaml` `ignore` patterns with the number of source files each hides. `filesHidden` is the total, counting a file once |
| `computedImports`    | `import(…)` and `require(…)` calls in the domain layer no rule can judge: a computed path, or a `require` of unknown origin  |
| `neverChecked`       | Scope left out by a recorded decision: applications, which the generator does not emit                                       |
| `strict`             | `{ enabled, failures }` for `--strict-assumptions`                                                                           |

None of this changes the exit code by default. A context may be declared before
its directory exists, so a missing root warns. With `--strict-assumptions` the
run exits `1` when a module root or a rule file is missing, a config key is
unknown, a module's check was skipped, or a domain import cannot be judged
(`computedImports`). Accepted baseline entries, allow-list entries and opt-in rules left off are choices, and never fail.

---

## What it checks

Reading your manifest and the optional invariant files, the linter enforces:

| Check                            | Source                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Manifest validity**            | `.architecture/manifest.yaml` (schema-validated; split manifests merged)                                                                                                                                                                                                                                                                                                                              |
| **Layer access rules**           | `layer-rules.yaml` → `layers[*].allowed_imports` — which layers may import which                                                                                                                                                                                                                                                                                                                      |
| **Cross-package import rules**   | `linter-config.yaml` → `package_rules` (`allowed_imports` / `cannot_import` / `restricted_to`)                                                                                                                                                                                                                                                                                                        |
| **Global whitelist**             | `linter-config.yaml` → `global_whitelist` — packages/subpaths importable from anywhere. Patterns are exact-match unless they end in `/**`. The **scaffold** writes `@{scope}/shared` + `@{scope}/shared/**` (kernel root **and** its subpaths). With **no `linter-config.yaml`**, the linter's built-in fallback is only `@{scope}/shared` (the kernel root — subpaths need an explicit `/**` entry). |
| **Server/client boundaries**     | `linter-config.yaml` → `subpath_conventions` — `server`/`client` subpath markers + allowed consumers                                                                                                                                                                                                                                                                                                  |
| **Context-declaration accuracy** | **Opt-in** — off unless `linter-config.yaml` sets `context_declarations.enforce: true`. Then: every declared port/adapter in `bounded_contexts[*].layers` (inline, or merged from `.architecture/contexts/**/context.yaml`) must name a symbol its own context exports                                                                                                                                |

TypeScript analysis resolves sources via `tsconfig.base.json` at the project
root.

### Import forms

The import rules above read `import … from "x"` declarations. The same rules, with
the same grants, are also applied to the other ways a file depends on a module:

- a re-export: `export { a } from "x"`, `export * from "x"`;
- a dynamic import with a literal path: `import("x")`;
- a type query: `import("x").T`, `typeof import("x")`;
- `import a = require("x")` and `require("x")`.

A re-export of a package the context may import is therefore allowed, and a
finding has the rule id and baseline key an import of the same module would have.
By default such a finding is a **warning** and an entry in `importForms.findings`
on the `--json` line, so upgrading does not fail a project that was green. To make
them violations:

```yaml
# .architecture/invariants/linter-config.yaml
import_forms:
  enforce: true
```

Then fix them, or accept the existing ones with `--update-baseline`.

A path that is computed (`import(name)`) cannot be judged by any rule. In the
domain layer such calls are listed under `assumptions.computedImports`, and
`--strict-assumptions` fails on them. Parentheses, `as`, `satisfies` and `!` around
a literal path do not make it computed.

`require` is the module loader when it is Node's own or comes from `createRequire`
of `node:module`, under any import name. A function a project declares itself and
calls `require` is left out. When its origin is neither, for example a parameter or
the result of another function, the call is listed like a computed path.

Not read: `module.require`, the loader under another name
(`const load = createRequire(…)`), a loader called without a name of its own
(`createRequire(…)("x")`), and paths assembled from constants.

### Context-declaration accuracy

| Rule                        | What fails                                                                                                               |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `context-declaration-drift` | `layers.application.ports.in` / `.out` / `layers.infrastructure.adapters` names a symbol no file in that context exports |

A declaration is satisfied when **some file in the declaring context exports a
symbol of exactly that name** — union across the context, so barrels and
`export { X as Y }` renames count (the alias is what a consumer imports).
Filenames are not consulted; a symbol rename is exactly the drift this catches.
Test files (`__tests__/`, `*.test.ts`) and `templates/` payload do not count as
the context's export surface, and `export *` is not followed (a star re-export of
another package's symbol is not ownership).

**Only one direction is checked.** A symbol the code exports and the manifest
does not name produces nothing: these lists are a curated ownership registry, not
a file inventory, so an absent entry is not a defect. Do **not** add a stub to
satisfy a failing entry — fix the spelling, move the entry to the context that
defines the symbol, or delete it.

Sibling lists (`use_cases`, `entities`, `value_objects`, `ui.components`) are
checked the same way but reported as **warnings**, not failures.

The code side is **TypeScript exports as your `tsconfig` resolves them**. A
context implemented in plain JavaScript, or whose sources the TypeScript project
does not include, exports nothing the linter can see — declare `layers` only for
contexts the TypeScript project actually covers.

#### This rule is OPT-IN, and absent config means off

```yaml
# .architecture/invariants/linter-config.yaml
context_declarations:
  enforce: true
```

Without that key the rule does not run. Only a literal `true` arms it.

The reason is that two different documents share this schema:

- a **curated registry** — what `.architecture/contexts/**` is in the Hexagen
  repo. Entries name exported symbols, and an entry naming nothing is a defect
  (ADR-0057). This rule is the check for that.
- a **specification** — what a generated project's manifest is. Entries are
  spelled as **file names** (`Prisma.adapter.ts`, `rest-controller.in-port.ts`),
  and with `generator.sync.stubs.enabled: false` the elements they name are
  deliberately never created.

Symbol matching is correct for the first and meaningless for the second, and
nothing in the data distinguishes them — so the project says which it has.
Defaulting to on failed every scaffold for being a scaffold, which is why the
default is off and why the scaffold does not emit this key.

**No declarations, no findings either.** `layers` is optional at every level,
and a context whose directory does not exist yet is skipped entirely — so even
with the rule armed, a repo with no `.architecture/contexts/`, a hand-written
adopt-style manifest, or a context declared before its package is scaffolded
cannot fail. It can only fail a repo that opted in _and_ made a claim.

### Layer purity

Beyond `allowed_imports`, `domain/` and `application/` files are held to three
purity rules (ADR-0054 §2), and a fourth that a project turns on:

| Rule                          | What fails                                                                      | Layers              |
| ----------------------------- | ------------------------------------------------------------------------------- | ------------------- |
| `cross-layer-relative-import` | a relative import that resolves into a different layer the rules do not allow   | domain, application |
| `node-builtin-in-layer`       | `node:fs`, `fs`, `path`, … — Node builtins have no business inside these layers | domain, application |
| `npm-package-in-domain`       | a bare npm package specifier, unless allowlisted for that bounded context       | domain only         |
| `npm-package-in-application`  | the same, against `application_package_allowlist`. **Opt-in**                   | application only    |

Same-layer relative imports are always legal, and a relative import whose target
sits in no layer at all is not this rule's business.

Test files are outside `node-builtin-in-layer` and the two npm-package rules
only: files named `*.test.ts` / `*.test.tsx` / `*.spec.ts` / `*.spec.tsx` are
never checked by these rules, whatever the configuration; files under
`__tests__/` are skipped (by every import check) only when
`test_double_rules.allowed_cross_package_imports` is `true`. The reason: a unit
test's own `vitest` and `node:assert/strict` imports are the harness, not a
layer dependency. Every other rule — `cross-layer-relative-import`, the
cross-package ladder, subpath and server-marker conventions — still applies to
a co-located test file exactly as it does to production code.

Declare an exception for the third rule in `linter-config.yaml`:

```yaml
domain_package_allowlist:
  - package: manifest-generation # bounded context ('*' for all)
    allowed_packages:
      - js-yaml
```

The list is **empty by default**: a scaffolded project inherits no exceptions.

#### npm packages in the application layer

By default the application layer may use any npm package; it is the composition
seam. A project that wants packages behind ports there as well turns the fourth
rule on, with an allow-list of the same shape:

```yaml
application_packages:
  enforce: true
application_package_allowlist:
  - package: billing # bounded context ('*' for all)
    allowed_packages:
      - zod
```

Until `enforce` is `true` the allow-list has no effect. A
type-only import counts, as it does in the domain. An alias from `tsconfig`
`paths` that resolves to a source file of the project is not a package. A finding
on a re-export, a dynamic import or another [import form](#import-forms) is a
warning unless `import_forms.enforce` is on too.

### Browser globals in the domain

`dom-global-in-domain` is **opt-in**:

```yaml
domain_globals:
  enforce: true
```

It reports `window`, `document`, `localStorage`, `sessionStorage`, `navigator`,
`indexedDB`, `XMLHttpRequest` and `location` used as a value in a `domain/` file,
once per name and file. `typeof window === "undefined"`, `globalThis.document`,
`globalThis["document"]` and destructuring from `globalThis` (`const { document } =
globalThis`, a parameter default, an assignment) are uses. A name the
file binds itself (a variable, a parameter, an import), a property called
`location`, a type, a comment and a string are not; `declare const window` binds
nothing. The project's `lib` setting makes no difference. `*.test.*` and `*.spec.*`
files are exempt. There is no allow-list; existing uses go into the baseline.

Not read: a global reached through another name for the global object, such as
`self`, or a variable that holds `globalThis`.

### Source files outside the layers

`source-outside-layers` is **opt-in**:

```yaml
source_outside_layers:
  enforce: true
source_outside_layers_allowlist:
  - package: billing # bounded context ('*' for all)
    allowed_files:
      - lock.ts
```

A file directly under a context's `src/` is in no layer, so the layer rules do
not hold it to anything. The rule reports each such `.ts`, `.tsx`, `.mts` or
`.cts` file except the entry points `index.ts`, `server.ts`, `client.ts` and
`cli.ts`. It does not report:

- `*.test.*` and `*.spec.*` files, or declaration files (`*.d.ts`);
- a file in any directory under `src/`, whether or not that directory is a layer;
- a file that `layout.yaml` maps to a layer, or hides with `ignore`;
- anything outside `<context root>/src/`.

Names and contexts are matched exactly, case included. An allow-list entry takes
a file name with no directory and no `*`. An entry that matches no file is not reported;
`--assumptions` lists every entry.

### The ratchet baseline

An existing project rarely starts clean, so the linter fails only on violations
that are **not** already recorded in a committed baseline
(`.architecture/arch-lint-baseline.json` by default):

- seed it once with `hexagen-lint --update-baseline`, then commit it;
- every later run fails on any violation missing from the file — that is a
  regression;
- as violations get fixed, the run names the entries that no longer reproduce so
  the fixing change can delete its own lines. The file is expected to shrink and
  never to grow; when it is empty, delete it and the linter is strict.

No baseline file means everything is enforced. A baseline that exists but cannot
be parsed is a fatal error, for the same reason a malformed config is.

---

## Required project files

| Path                                          | Required | Purpose                                                                                                                                                                              |
| --------------------------------------------- | :------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.architecture/manifest.yaml`                 |    ✅    | The architecture definition the linter validates against                                                                                                                             |
| `tsconfig.base.json`                          |    ✅    | Resolves TypeScript sources and path aliases                                                                                                                                         |
| `.architecture/invariants/layer-rules.yaml`   | optional | Per-layer access rules + shared-kernel layer allowance                                                                                                                               |
| `.architecture/invariants/linter-config.yaml` | optional | Cross-package `package_rules`, `global_whitelist`, `domain_package_allowlist`, `application_package_allowlist`, `source_outside_layers_allowlist`, subpath/server-marker conventions |
| `.architecture/arch-lint-baseline.json`       | optional | Accepted, pre-existing violations — the ratchet only fails on new ones                                                                                                               |

A project scaffolded by `@hexagen-monaco/sync` already ships all of these.

**"Optional" means absent, not broken.** A missing `layer-rules.yaml` /
`linter-config.yaml` warns and falls back to built-in defaults. A file that
exists but cannot be read or parsed is a **fatal error** (exit 2) — defaulting
there would silently disable every rule that file declares while the run still
reported "Architecture is compliant". An empty or comments-only file parses
cleanly and is treated as a legitimate empty config, not an error.

A `linter-config.yaml` larger than 1 MiB (1,048,576 bytes) is the same fatal error.
So is a wrong type or an unknown key inside `application_packages`,
`application_package_allowlist`, `domain_globals`, `source_outside_layers` or
`source_outside_layers_allowlist`, and so is an allow-list past its limits (1,000
entries, 1,000 files in one, 255 characters in a name). A key no rule reads elsewhere in the file is still
only listed under `assumptions.unknownConfigKeys`.

---

## Requirements

| Requirement | Version                              |
| ----------- | ------------------------------------ |
| Node.js     | ≥ 20                                 |
| Module kind | ESM (`"type": "module"` in consumer) |

---

## Links

- **`@hexagen-monaco/sync`** — the generator this linter pairs with: https://www.npmjs.com/package/@hexagen-monaco/sync
- **Repository:** https://github.com/martinkrakowski/hexagen-monaco
- **Issues:** https://github.com/martinkrakowski/hexagen-monaco/issues

---

## License

Licensed under the Functional Source License, Version 1.1, ALv2 Future License (FSL-1.1-ALv2). See [LICENSE](./LICENSE). Internal use, including commercial internal use, is permitted; competing use is not. Each published version converts to Apache-2.0 two years after it is made available. Versions published before this change keep the licence they were released under.

This package also contains compiled code from these packages of the same repository: `@hexagen/project-configuration` and `@hexagen/shared`. In the repository they are in the tier "Platform and generator packs" (see [LICENSING.md](https://github.com/martinkrakowski/hexagen-monaco/blob/main/LICENSING.md#what-the-npm-packages-contain)).

Everything inside a published version of this package, including that compiled code, is licensed under FSL-1.1-ALv2 in the form in which it is published; the source of those packages in the repository stays in the proprietary tier. This describes each version as published and does not change any published version's licence.

The Hexagen-Monaco name is a trademark of Krakowski Cloud Solutions, LLC.
