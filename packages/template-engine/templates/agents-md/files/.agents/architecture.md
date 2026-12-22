# Architecture

Style: **{architecture_style}**

> {project_description}

## Universal Boundary Rules

These hold regardless of style and are enforced in review:

- **Dependencies point inward / downward.** Business logic never imports
  framework, transport, or persistence code. The edges depend on the core, not
  the other way round.
- **No circular dependencies** between modules.
- **I/O lives at the edges.** Network, filesystem, database, and clock access
  are isolated behind a thin boundary so the core stays pure and testable.
- **One reason to change per module.** If a file mixes business rules with
  wiring, split it.

## Layer Conventions

The naming below is the convention for the **{architecture_style}** style. If
your style differs, keep the *intent* (clear boundaries, inward dependencies)
even if the folder names change.

- **hexagonal** — `domain/` (entities, value objects, pure logic), `application/`
  (use cases + `*.port.ts` interfaces), `infrastructure/` (`*.adapter.ts`
  implementations). Domain imports nothing outward; adapters implement ports.
- **layered** — `presentation/` → `application/` → `domain/` → `infrastructure/`,
  each layer importing only the one below it.
- **feature-based** — top-level `features/<name>/` slices, each self-contained;
  shared code lives in a `shared/` module that features may import but that
  never imports a feature.
- **monolith** — keep modules cohesive and dependencies explicit; resist a
  single god-module by grouping by responsibility.

## Adding Code

1. Identify the layer the change belongs to.
2. If it crosses a boundary, define/extend a port (interface) rather than
   reaching across directly.
3. Put the test next to the module (see `.agents/testing.md`).

## Reading a Violation

`yarn lint:arch` names the context, the file, the import and the problem. Look up
the allowed answer; do not guess it:

| The finding is about           | What is allowed is written in                                                             | Usual fix                                                              |
| ------------------------------ | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| An import from another context | `depends_on` of the importing context, in `.architecture/manifest.yaml`                   | Use a context already listed there, or one of type `shared-kernel`      |
| An import from another layer   | `allowed_imports` of the file's layer, in `.architecture/invariants/layer-rules.yaml`     | Declare a port in `application/`, implement it in `infrastructure/`     |
| A Node builtin                 | Nowhere: not allowed in `domain/` or `application/`                                       | Put the I/O behind a port                                              |
| An npm package in `domain/`    | `domain_package_allowlist`, in `.architecture/invariants/linter-config.yaml`              | Wrap the package in an adapter                                         |

Fix the code, not the file in the middle column. A new entry there is an
architecture decision: ask for it, and say why the code needs it.
