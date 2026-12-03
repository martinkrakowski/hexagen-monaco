# Licensing

Hexagen-Monaco is licensed in three tiers. Each directory that carries its own
`LICENSE` file is licensed as that file says; everything else is covered by the
root [`LICENSE`](./LICENSE).

| Tier                         | Licence (SPDX)                                  | Where                                                                                                                                     |
| ---------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Command-line toolchain       | `FSL-1.1-ALv2`                                  | `packages/sync` (`@hexagen-monaco/sync`), `tools/arch-linter` (`@hexagen-monaco/arch-linter`), `packages/ontology`, `packages/mcp-server` |
| Contract schemas             | `Apache-2.0`                                    | the `*.schema.json` files in `docs/kernel`                                                                                                |
| Platform and generator packs | Proprietary, all rights reserved (`UNLICENSED`) | the web app (`apps/web`), the terminal app (`apps/tui`), every other package under `packages/` and `shared/`, and the hosted services     |

`tools/orchestration` (`@hexagen-monaco/orchestration`) is not part of the
arrangement above; it keeps the licence in its own `LICENSE` file.

**Versions already published keep the licence they were released under.** The
terms above apply to new versions only. Nothing published earlier is relicensed,
republished or re-tagged.

The FSL-1.1-ALv2 text is the unmodified Functional Source License template from
<https://fsl.software>, with the year and licensor filled in. Each version
converts to Apache-2.0 two years after it is made available. The Apache-2.0
text is the standard text from <https://www.apache.org/licenses/LICENSE-2.0>.

The Hexagen-Monaco name is a trademark of Krakowski Cloud Solutions, LLC and is
independent of the code licences. For commercial licensing, open a GitHub issue
titled `[commercial]` or write to commercial@hexagen.dev.
