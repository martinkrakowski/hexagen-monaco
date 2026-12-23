# Hydrate the Visualizer with Add-On Selections

**Status:** SHIPPED (checked 2026-12-23 at 0.20.0): #228 and #229 (the mapping data) and #230 and #231 (the canvas overlay, `apps/web/features/hexagon-canvas/addon-overlay.ts`). 43 of the 47 template manifests declare `provides`. Earlier status: **Build-ready — Q3 resolved (annotate-only); mapping-data foundation started.** The three open questions are settled (see [Resolution](#resolution--the-three-open-questions-settled)). Remaining build: the mapping data (schema + per-template `provides`/`scope` — _in progress_) → thread `addOnsAnswers` into the canvas → the compass join + rendering.
**Sequenced after** the template-content expansion (now complete: `mcp-server` #226 + `mcp-server-http` #227). The two were independent — the materialization path is generic, so template content needed zero visualizer work.

## Problem (as it was before #228–#231)

_Historical: the canvas has shown add-on selections since #230 and #231. The text below describes the state this plan started from._

The wizard's add-on selections (`addOnsAnswers`) reach the **code view** (materialized files + notices — shipped #211–#223) but **not the architecture visualizer**. The hexagon canvas is built purely from the manifest — verified: `apps/web/features/hexagon-canvas` and `@hexagen/visualization` have **zero** add-on / `addOnsAnswers` references. So the user picks add-ons and the diagram doesn't change.

## Canvas audit (this gates the visual treatment — do it first)

The canvas **already renders adapter nodes** in a per-context **compass** layout: `packages/visualization/src/infrastructure/adapters/hexagonal-map-generator/generate-compass-nodes.ts` maps each context's manifest adapter fields to positioned nodes (`persistenceAdapter` → East, `messagingAdapter`/`telemetryProvider` → South, `uiFramework` → West, `apiFramework`/`infrastructureTarget` → North) emitted with `type: "adapter"`. The node vocabulary is `HexagonNodeType = bounded-context | entity | port | use-case | adapter | peer | group | inner`.

**Implication:** an add-on that _is_ an adapter (bullmq→messaging, supabase→persistence, Adobe→external-API) maps onto an **existing** node type and slot. The honest treatment is to **populate/annotate the existing compass adapter slot**, not invent a badge or a new node type — the user sees the add-on _completing_ the hexagon, not annotating it.

## Decisions

1. **Visual treatment (keyed off the audit).** Adapter-type add-ons → populate/annotate the matching context's existing compass **adapter** node, styled distinctly (add-on-provided vs core) with hover→source and jump-to-files. A **badge** is only the fallback for add-ons with **no** existing node mapping. Rejected: a separate add-on **layer** (implies add-ons are architectural peers of contexts — they aren't) and **package nodes** (new visual vocabulary, no mental-model payoff).
2. **Cross-cutting split — two buckets, not one.**
   - Shared **domain** primitives (value objects, events, shared ports) → the auto **shared-kernel** context (`scope: "shared"`).
   - Infra cross-cutting (docker, error-handling, telemetry, observability) → a project-level **"platform zone"** (`scope: "project"`): a thin strip / chip **outside** the context hexagons. Explicitly **not** a sixth context type — must not be mistaken for one.
   - **Reconciliation note — `error-handling` (deliberate, not an open question).** It's scoped `project` here (its dominant role is infra cross-cutting: RFC 7807 mapping, root middleware, React error boundary), but the JOB-INDEX context/plane table buckets it `shared-kernel` (its `Result`/`AppError` hierarchy is a shared domain primitive). A template that genuinely spans both is assigned by its **dominant** role, and the canvas rendering must pick **one** visual treatment — here, the platform zone. Flagged so the canvas PR treats this as a settled call, not an oversight to "fix."
   - **Reconciliation note — auth providers (deliberate).** The 10 auth providers (clerk/nextauth/better-auth/google-oauth/github-oauth/microsoft-entra/magic-link/adobe-ims-spa/supabase-auth/auth-mock) are scoped `project`: they're app-wide **root middleware** with no compass adapter slot. The JOB-INDEX buckets them as `identity`-context adapters (the pure-hexagonal framing), but in practice they wire session middleware at the app root, not into one context's port — so the platform zone is the honest rendering. The shared identity primitive (`UserContext`) is split to `shared-types` (`scope: "shared"`). Same deliberate-departure pattern as `error-handling`.
3. **Mapping is authoritative data, never path-inference.** Each add-on template declares `provides: "<capability>"` (e.g. `"messaging.out-adapter"`) + `scope: "context" | "shared" | "project"`. The canvas **resolves** context-scoped add-ons against the **same manifest adapter fields the compass already uses** (`messagingAdapter` / `persistenceAdapter` / `telemetryProvider`) — no parsing of `src/infrastructure/...` directory conventions. Authoritative on both sides of the join.

## Resolution — the three open questions (settled)

**Q3 — join semantics → ANNOTATE-ONLY (option 1).** The selection overlays the canvas; the architecture manifest is **never mutated**. Decisive framing: the project's source of truth is **already** manifest + add-on selections _combined_, not the manifest alone — `addOnsAnswers` persists in IndexedDB (#221), travels in the export payload (#222), and the code view materializes add-on outputs alongside core files. So an empty `messagingAdapter` field with a selected BullMQ add-on is **not** lost data — the selection is recorded in its own durable, portable layer. Annotate-only renders the two layers together, which is _coherent_ (not misleading), keeps `manifest = architectural intent` clean, and needs no confirmation UX or mutation risk. Options 2 (annotate-and-propose) and 3 (auto-write the field) are rejected: their only advantage — reconciling manifest+canvas — is moot once the selection layer is the recognized second source of truth, and 3 additionally blurs "what I designed" vs "what a template filled in."

**Q1 — multi-match → show on ALL matching contexts.** A pure overlay following the compass's existing per-context rendering; no target-picker UX.

**Q2 — field absence → ADD AN OVERLAY SLOT** (do **not** silently skip). The whole point is that the user picked an add-on without hand-setting the adapter field; the diagram must still show it. Manifest stays untouched.

## Acceptance criteria (correctness, not polish)

- **AC-1 — Layer distinction is load-bearing.** Add-on-provided adapter nodes **MUST** be visually distinct from manifest-declared ones, with a **legend** and **hover attribution** ("provided by the `<id>` add-on"). This is what makes "two layers shown together" honest rather than a diagram that contradicts the manifest — a **correctness requirement**, not styling polish. A build where the two are indistinguishable does **not** satisfy this workstream.
- **AC-2 — Overlap reconciliation.** When **both** the manifest field is set **and** a matching add-on selection exists for the same slot, render a **single node, annotated as add-on-provided** — never double-draw. This is the one point where the two layers touch, and it needs the defined rule.
- **AC-3 — Manifest is never written** from a selection (the Q3 = annotate-only invariant).

## Mapping (authoritative data — Decision 3; being built)

Each add-on declares `provides` + `scope` on its template manifest (hand-authored schema `packages/template-engine/src/domain/template-manifest.ts`; both fields land via the validator, and they are a pair — half-specified mapping fails fast). Context-scoped capabilities resolve against the compass adapter fields; project-scoped add-ons render in the platform zone (Decision 2). First-pass data (this workstream's opening step):

| Template            | `provides`                | `scope`   | Join target                                                        |
| ------------------- | ------------------------- | --------- | ------------------------------------------------------------------ |
| `bullmq`            | `messaging.out-adapter`   | `context` | `messagingAdapter` (South)                                         |
| `supabase`          | `persistence.out-adapter` | `context` | `persistenceAdapter` (East)                                        |
| `llm-adapter`       | `llm.out-adapter`         | `context` | external-integration / badge fallback (no dedicated compass field) |
| `shared-types`      | `kernel.user-context`     | `shared`  | shared-kernel context (UserContext + session primitives)           |
| `docker`            | `platform.container`      | `project` | platform zone                                                      |
| `error-handling`    | `platform.error-handling` | `project` | platform zone                                                      |
| `eslint-no-console` | `platform.lint`           | `project` | platform zone                                                      |

`shared-types` is the confirmed `scope: "shared"` exemplar: UserContext + MOCK_USER + session helpers, the auth-ecosystem prerequisite — so the shared-kernel branch **is** exercised and the canvas must build it.

**Batch 2** maps `shared-types` + the Adobe family + auth providers (grouped — the authoritative per-template values live in the manifests):

| Group                    | Templates                                                                                                                      | `provides`                         | `scope`   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- | --------- |
| Adobe API services       | `adobe-firefly-core` + 13 Firefly/Creative service add-ons                                                                     | `external-integration.out-adapter` | `context` |
| Adobe storage presigners | `adobe-firefly-storage-{s3,gcs,azure}`                                                                                         | `external-integration.out-adapter` | `context` |
| Auth providers           | clerk, nextauth, better-auth, google-oauth, github-oauth, microsoft-entra, magic-link, adobe-ims-spa, supabase-auth, auth-mock | `platform.auth`                    | `project` |

- **Adobe is flat:** all 17 share one `external-integration.out-adapter` — none has a dedicated compass field, so each renders as an external-integration badge labelled by add-on id (AC-1). Storage presigners use the same (Firefly-asset IO, **not** the app's domain persistence — a `persistence.out-adapter` here would misleadingly annotate the project's storage slot).
- **`adobe-ims-spa` is in the auth group (`project`), not an Adobe service** — the `adobe-` prefix is a namespace artifact, not an architectural classification.
- Auth providers are mutually exclusive, so the platform zone shows a single auth chip. See the auth reconciliation note in Decision 2.
- **Still unmapped (a later batch, NOT this PR):** the AI/agent contexts (`langgraph`, `bedrock-agentcore-runtime`/`-services`, `mcp-server`/`mcp-server-http`), cross-cutting infra (`observability`, `rate-limiting`, `ci-github-actions`, `env-setup`), `design-system`, and `llm-adapter-bedrock`. (`agents-md` is docs-only and `__example__` is a fixture — neither gets a mapping.) After this, 34/47 manifests carry `provides`/`scope`.

## Canvas wiring (verified before build)

Traced end-to-end before writing any canvas code:

- **The canvas already receives `wizardData`** (`ArchitecturePreviewPane` → `<GraphCanvasWrapper wizardData={wizardData} />` → `useCanvasState(projectId, wizardData)`), and `WizardData` (= `ProjectSpec`) includes `addOnsAnswers`. **No new provider/context/state-lift needed.**
- **`SelectedAddOnsProvider` is a red herring — don't chase it.** It wraps only the _left_ (wizard) panel in `ProjectWorkspace`, so the canvas (middle panel) can't reach it; and it holds live `selectedIds`, not the persisted `addOnsAnswers`. The canvas reads `wizardData.addOnsAnswers` (consistent with the Q3 two-layer source of truth).
- **The one real gap (fixed in step 1):** `wizardData.addOnsAnswers` was always `{}`. `useWizardForm` builds `wizardData` via `buildWizardData(boundedContexts, externalContexts, peerMappings, governance)` — omitting the optional 5th `addOnsAnswers` arg (which defaults `{}`). `buildWizardData` already accepts + returns it; the fix is the call site: `useWatch({ name: "addOnsAnswers" })` → pass as the 5th arg.
- **`canvasHash` granularity (deliberate):** the `wizardData`-rebuild trigger hashes only the **selected id set** (`Object.keys(addOnsAnswers).sort()`), NOT the full answer map. A change in _which_ add-ons are selected redraws the canvas; changing a per-add-on question answer (e.g. a BullMQ queue name) does not — it doesn't affect the overlay, and a full compass regeneration is expensive.
- **Empty/hydration:** `useWizardData` is synchronous (no loading flag); `useWatch` is reactive (not stale on reload); `addOnsAnswers` is `{}` until hydrated → the overlay shows nothing (graceful; the base canvas already renders "No Architecture Data" during hydration). The standalone `/architecture-viewer` route passes no `wizardData` → no overlay (no work there).

## Sequencing

1. ~~Template content~~ — **done** (#226, #227).
2. ~~Mapping data~~ — **done** (#228 first pass + #229 Adobe/auth/shared-types; 34/47 manifests mapped, 13 deferred).
3. **Thread `addOnsAnswers` into the canvas + extend the web manifest bundle** with `provides`/`scope` — **THIS PR, step 1** (see Canvas wiring; `generate-template-questions.ts` picked only `id/name/description/requires/conflicts`).
4. Compass join + rendering per the Decisions and Acceptance criteria above — the feature logic, after step 1 is green.
