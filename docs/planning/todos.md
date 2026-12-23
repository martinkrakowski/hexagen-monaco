# Planning TODOs

A checklist index of outstanding work and the files it references. Each item below
was checked against `main` at 0.20.0; a ticked item names the pull request that
closed it. The background of tracks A to D is in
[generated-output-correctness-followups.md](./generated-output-correctness-followups.md).

_Last updated: 2026-12-23._

## ✅ Done — generated-output-compiles arc

- [x] **#242 → #244** — port/adapter stub naming (`normalizeStubName`)
- [x] **#245 → #247** — adapter ↔ shared-base port resolution
- [x] **#249 → #250** — package-root `src/index.ts` barrel (external mode only)
- [x] **#246 + #248 → #251** — use-case stubs: shared `Result` kernel + `generateUseCaseFromPort` interface/ctor + collision safety
- Guards: `packages/sync/__tests__/integration/generated-stub-typecheck.test.ts`, `.../related-port-resolution.test.ts`, `packages/sync/__tests__/generators/{shared-kernel,port-analyzer-usecase,barrels-recursive}.test.ts`
- Also done (context): [wire-architectural-template-into-generation.md](./wire-architectural-template-into-generation.md), [materialize-cross-context-communication.md](./materialize-cross-context-communication.md), [hydrate-visualizer-with-addons.md](./hydrate-visualizer-with-addons.md)

## ✅ Done — tracks A to D

### Track A — compile loose ends → [generated-output-correctness-followups.md](./generated-output-correctness-followups.md)

- [x] **A1** — obsolete: #318 deleted `wiring.ts` and `test-generator.ts`, the two generators this item was about; issue [#252](https://github.com/martinkrakowski/hexagen-monaco/issues/252) is closed as not planned.
- [x] **A2** — #434: stub placement follows `generator.sync.layers.*.folder` through `packages/sync/src/domain/services/layer-dir-resolver.ts`.
- [x] **A3** — #434: one normalizer, `packages/sync/src/domain/services/name-normalizer.ts`.

### Track B — AI manifest staged pipeline rewire

- [x] #284 added the full pipeline (stages 0 to 6) and #331 deleted the 4-pass stub, `ExecuteStagedGenerationUseCase`. The live use case is `packages/agentic-interaction/src/application/use-cases/staged-generation/execute-full-staged-generation.use-case.ts`.

### Track C — add-on templates

- [x] Selected add-ons reach the code view, the ZIP and the GitHub export (#211 to #214, #217 to #220): [wire-addon-materializer-into-generation.md](./wire-addon-materializer-into-generation.md), [hydrate-code-view-with-addon-templates.md](./hydrate-code-view-with-addon-templates.md), [surface-addon-warnings-and-errors.md](./surface-addon-warnings-and-errors.md).
- [x] The catalogue grew by `mcp-server` (#226), `mcp-server-http` (#227) and `orchestration` (#698); `packages/template-engine/templates/` holds 47 templates.

### Track D — NitroJS → [add-nitrojs-api-backend-template.md](./add-nitrojs-api-backend-template.md)

- [x] **Phase 1 (parity)** — #254: `"nitro"` is in the selector (`packages/project-configuration/src/schema.ts`).
- [x] **Phase 2 (materialize)** — #255: the Nitro app template is in `packages/sync/src/generators/apps-framework-templates.ts`, and `packages/wizard-orchestration/src/application/wizard-to-manifest.ts` reads `infrastructureTarget`.

## ⬜ Remaining

What the plans checked on 2026-12-23 still leave open. A stamped plan's status line has the detail.

- [ ] [findings-store.md](./findings-store.md) — G5 (`hexagen findings`), G6 (MCP reader), G6b (web generation), G7 (`hexagen findings new`).
- [ ] [gates-for-generated-projects.md](./gates-for-generated-projects.md) — G2 (`quality-gate`), G4 (`pr-reviewers`), G5 (their findings).
- [ ] [pr-agent-review-replication.md](./pr-agent-review-replication.md) — R1 is partly done: #1016 set the `patch_extra_lines_*` keys in `.pr_agent.toml` (10 before and after; the plan proposed 40 and 20). The plan records no replay of merged PRs. Gates G4 waits on R1 to R3.
- [ ] [2026-11-28_ontology-package-plan.md](./2026-11-28_ontology-package-plan.md) — HXO30 (deferred until its trigger) and HXO32.
- [ ] [2026-11-29_offline-discovery-inputs-plan.md](./2026-11-29_offline-discovery-inputs-plan.md) — readers for sample exports, documents and notes.
- [ ] [2026-10-07_indexeddb-to-postgres-migration-plan.md](./2026-10-07_indexeddb-to-postgres-migration-plan.md) — governance threads on the server (step 4), and a decision on the legacy migration steps that #824 kept (step 7).
- [ ] [migration-storage-hardening.md](./migration-storage-hardening.md) — not started: the shared `safe-local-storage.ts` helper does not exist.

Optional or deferred by decision: kit plan 1 lane 1B, import round trip Phase B, consumer contract H4.

## Other planning docs

Checked on 2026-12-23 unless the line says otherwise.

- [bounded-context-type-enum-consolidation.md](./bounded-context-type-enum-consolidation.md) — done: #201 (PR A), #208 (PR B), #206 (PR C), #205 (PR D).
- [projects-new-regression-remediation.md](./projects-new-regression-remediation.md) — done: #197, #198, #199, #200.
- [stage6-async-review-and-context-name-fix.md](./stage6-async-review-and-context-name-fix.md) — Part C done in #350, Part B-lite in #434; B-full was left as a follow-up.
- [managed-deploy-compose.md](./managed-deploy-compose.md) — superseded; see its status line.
- [phase-3-7-execution-plan-v1.md](./phase-3-7-execution-plan-v1.md) — a pointer to [core-implementation/](./core-implementation/), where the content moved.
- [github-publish-and-editor-push.md](./github-publish-and-editor-push.md) — the connected repository and the editor push are in (#185, #193); Phase 4 was not assessed.
- [publish-progress-and-ci-scaffolding.md](./publish-progress-and-ci-scaffolding.md) — Feature A (the progress dialog) is in (#191); Feature B was not assessed.
- [github-integration-completion.md](./github-integration-completion.md) — Phase 0 is in (#121); later phases were not assessed.
- Not assessed: [ai-generating-screen-followups.md](./ai-generating-screen-followups.md), [three-plane-system-overview.md](./three-plane-system-overview.md), [core-implementation/](./core-implementation/), [generator-templates/](./generator-templates/).
