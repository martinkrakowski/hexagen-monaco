# ADR-0073: Licence tiers for new versions

## Status

Accepted (owner, 2026-12-03). **Supersedes ADR-0066** and, on tier membership,
ADR-0061.

## Context

ADR-0066 kept only `tools/arch-linter` under the Functional Source License and
left the generator (`packages/sync`) under an evaluation licence.

## Decision

For new versions only:

1. **FSL-1.1-ALv2** for the command-line toolchain: `packages/sync`,
   `tools/arch-linter`, `packages/ontology` and `packages/mcp-server`.
2. **Apache-2.0** for the contract schemas (`docs/kernel/*.schema.json`).
3. **Proprietary, all rights reserved** for the web platform, the hosted services
   and the generator packs (`UNLICENSED`, `"private": true`).

The FSL text is the unmodified template from fsl.software. Every package that
is published carries its own `LICENSE` file and a matching `license` field.
Versions published before this change keep the licence they were released
under. No generated-output grant is part of this decision. `LICENSING.md`
holds the package-to-licence map.

## Consequences

- ADR-0066 and ADR-0061 no longer describe current licensing.
- `scripts/prepare-publish-package.js` keeps refusing a package with no
  `LICENSE` of its own.
- A package placed in a tier changes tier only by a new ADR.

## Amendment (2026-12-03, owner)

`tools/orchestration` (`@hexagen-monaco/orchestration`) is placed in the proprietary
tier (`UNLICENSED`, `"private": true`), with the proprietary text in its `LICENSE`.
The already-published 0.2.0 keeps its original licence; the change applies to new
versions only.
