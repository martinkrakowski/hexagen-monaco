# Licensing

Hexagen-Monaco is licensed in three tiers. Each directory that carries its own
`LICENSE` file is licensed as that file says; everything else is covered by the
root [`LICENSE`](./LICENSE).

| Tier                         | Licence (SPDX)                                  | Where                                                                                                                                                        |
| ---------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Command-line toolchain       | `FSL-1.1-ALv2`                                  | `packages/sync` (`@hexagen-monaco/sync`), `tools/arch-linter` (`@hexagen-monaco/arch-linter`), `packages/ontology`, `packages/mcp-server`                    |
| Contract schemas             | `Apache-2.0`                                    | the `*.schema.json` files in `docs/kernel`                                                                                                                   |
| Platform and generator packs | Proprietary, all rights reserved (`UNLICENSED`) | the web app (`apps/web`), the terminal app (`apps/tui`), `tools/orchestration`, every other package under `packages/` and `shared/`, and the hosted services |

`tools/orchestration` (`@hexagen-monaco/orchestration`) is in the proprietary tier
(`UNLICENSED`, `"private": true`), like the other platform packages. Version
0.2.0, already published, keeps the licence it was released under.

**Versions already published keep the licence they were released under.** The
terms above apply to new versions only. Nothing published earlier is relicensed,
republished or re-tagged.

## What the npm packages contain

Each package published to npm also contains compiled code from other packages
of this repository. The `license` column is the field of that name in the other
package's `package.json`; the tier is the one the table above gives it.

| npm package                   | Also contains compiled code from | `license`      | Tier in this repository      |
| ----------------------------- | -------------------------------- | -------------- | ---------------------------- |
| `@hexagen-monaco/sync`        | `@hexagen/ontology`              | `FSL-1.1-ALv2` | Command-line toolchain       |
| `@hexagen-monaco/sync`        | `@hexagen/project-configuration` | `UNLICENSED`   | Platform and generator packs |
| `@hexagen-monaco/sync`        | `@hexagen/shared`                | `UNLICENSED`   | Platform and generator packs |
| `@hexagen-monaco/sync`        | `@hexagen/template-engine`       | `UNLICENSED`   | Platform and generator packs |
| `@hexagen-monaco/arch-linter` | `@hexagen/project-configuration` | `UNLICENSED`   | Platform and generator packs |
| `@hexagen-monaco/arch-linter` | `@hexagen/shared`                | `UNLICENSED`   | Platform and generator packs |

`@hexagen-monaco/sync` also contains the template files in
`packages/template-engine/templates`.

Everything inside a published npm package, including the compiled code and
template files listed above, is licensed under that package's licence
(FSL-1.1-ALv2) in the form in which it is published. The source of those
packages in this repository stays in the tier listed above. This describes each
version as published and does not change any published version's licence.

## Licence texts

The FSL-1.1-ALv2 text is the unmodified Functional Source License template from
<https://fsl.software>, with the year and licensor filled in. Each version
converts to Apache-2.0 two years after it is made available. The Apache-2.0
text is the standard text from <https://www.apache.org/licenses/LICENSE-2.0>.

The Hexagen-Monaco name is a trademark of Krakowski Cloud Solutions, LLC and is
independent of the code licences. For commercial licensing, open a GitHub issue
titled `[commercial]` or write to commercial@hexagen.dev.
