---
id: 0002
subject: arch-linter
subjectKind: component
subjectVersion: "0.12.1"
fixedIn: "0.18.0"
class: coverage-gap
severity: medium
surface: lint
status: fixed
---

## What happens

A module whose resolved root directory does not exist is skipped, and the skip
produces no diagnostic. The linter does not name the module, does not name the
path it looked for, and does not count the module as unevaluated. It returns and
the run continues to a clean exit.

A gate that returns silently is indistinguishable from a gate that passed. The
tree that is fully evaluated and the tree with a typo in a module name produce
the same output, so the typo is invisible for as long as nobody compares the
scanned-file count against the manifest by hand.

This is independent of which units the linter governs. Whatever the set is, a
member of it that cannot be found should say so.

## Minimal repro

Declare a module in the manifest whose root directory does not exist — a
renamed package, a typo in the name, a context added before its directory. Run
the linter: it exits clean and reports nothing about that module. Delete the
entry entirely and run again: the output is identical. Two manifests that
disagree about a module produce the same clean result.

## Fix

The run names the module and the resolved path that was looked for, as a warning,
and counts it on the assumptions line and under `assumptions.moduleRootsMissing`
in the `--json` line.

**It warns by default, deliberately.** A missing root is either a manifest error
or an expected state: a context may be declared before its directory is
scaffolded, and a rename passes through the same state. Failing by default would
turn those projects red on upgrade. A project where every declared module exists
opts in with `--strict-assumptions`, and the run then exits 1.

Pinned by `tools/arch-linter/__tests__/cli-verdict-assumptions.test.ts`, which
goes red when the diagnostic or the opt-in failure is removed.
