# ADR-0063: Quota Metering Disposition

**Date:** 2026-08-17
**Status:** Accepted. Amended 2026-12-23
**Type:** Product
**Runbook ID:** quota-D2
**Relates to:** [`docs/planning/llm-execution-and-free-tier-overhaul.md`](../../docs/planning/llm-execution-and-free-tier-overhaul.md) lines 207–213 (the closeout); ADR-0046 (parenthetical only — not the decision record); [`2026-08-17-fde-gtm-development-runbook.md`](../../docs/planning/2026-08-17-fde-gtm-development-runbook.md) Phase 0.4 / quota-D2

> Numbering note: Phase −1 batch. The historical ADR-0009/0010 numbering collisions are not reused.
>
> Naming: **quota-D2** (this ADR) ≠ runbook **D-2** (README, ADR-0062) ≠ architecture-remediation **D2** (BYOK persistence). Always qualify.

## Context

Two prior drafts of the positioning runbook each reversed a closed product decision in opposite directions.

The facts, re-verified in the independent review (claim 5 / N2) and adjudicated in §8:

- Five generate routes meter unconditionally. `extract-decisions` and chat correctly gate on session. BYOK is never metered (BYOK exists only on chat and returns before the quota check).
- The spec→convert double-charge (a loose-spec import burns 2 of 10 daily generation credits) was flagged in PR #337, recorded as decision D2 on 2026-07-25, and formally closed **"leave as-is"** on 2026-08-13 in `docs/planning/llm-execution-and-free-tier-overhaul.md:207-213`. That planning-doc closeout is the decision record.
- ADR-0046:118 mentions a planned GitHub-login subscription gate in passing (a security-posture paragraph about OAuth scope). That mention is a **parenthetical**, not the metering decision, and must not be cited as one.
- The genuine residual inconsistency: signed-in users are still metered on the five generate routes, while chat / extract-decisions bypass when a session exists. PR #337's stated "signed-in + BYOK bypass" is therefore only half-true on generate.

A Phase 0 "fix" that added an unconditional signed-in bypass on generate would hand unlimited _server-paid_ cloud generation to anyone who completes GitHub OAuth. OAuth here is publish-authorization, not entitlement: there is no accounts table, no subscription, and no billing. That remedy is worse than the inconsistency.

The cautionary tale for Phase −1: this decision almost flipped twice because it lived only in a planning doc. Hence this ADR.

## Decision

**Leave metering as-is.** Do not touch quota code in the positioning arc.

- The spec→convert double-charge stays. It is a closed decision, not a defect to reopen.
- The signed-in / generate inconsistency is **an open product question for the subscription-gate design**. It is not a Phase 0 or Phase 1 bug. Implement nothing now.
- GitHub OAuth remains publish-authorization. It is not an unmetered-generation entitlement.

### Do-not-touch files

The following files are frozen against metering edits by this ADR. A PR that "fixes" quota behavior in any of them reverses this decision:

- `apps/web/lib/enforce-quota.ts`
- `apps/web/app/api/manifest/generate/route.ts`
- `apps/web/app/api/manifest/generate/stage/route.ts`
- `apps/web/app/api/manifest/generate/spec/route.ts`
- `apps/web/app/api/manifest/generate/spec/convert/route.ts`
- `apps/web/app/api/manifest/generate/local/route.ts`
- `apps/web/app/api/plan/extract-decisions/route.ts`
- `apps/web/app/api/llm/chat/route.ts`

Store and limiter implementations (`apps/web/lib/quota-store.ts`, `apps/web/lib/byok-store.ts`, `apps/web/lib/rate-limiter.ts`) are also out of scope for metering policy. Deploy-topology wiring of their db-path env vars is ADR-0064, not this ADR, and does not change their code.

## Consequences

- Phase 0.4's trust-fix list is the stale "ships dark" comment and the `hasByokKey` per-provider bug only. Quota is not on that list.
- The subscription-gate design (Phase 2) must explicitly answer: do signed-in free users stay metered on generate until they pay, or does a verified account become the entitlement boundary? Either answer is fine; silent drift from this ADR is not.
- Citing ADR-0046 as the quota decision is a documentation error. Cite this ADR and the 2026-08-13 closeout.

## Amendment 2026-12-23: daily limits per account

The product now requires an account (ADR-0070), so limits count per account. There is no paid tier: every account is a free account. This amendment answers the open question above and replaces the sections it names; the text above is kept as the record.

1. **Who is counted.** The signed-in user, taken from the verified session. A cookie no longer identifies anyone for counting.
2. **Limits per UTC day.** One limit per account and one for all accounts together, on the operator's key.

   | Kind                                                                                                                               | Per account | All accounts together |
   | ---------------------------------------------------------------------------------------------------------------------------------- | ----------- | --------------------- |
   | Generation (each generate route call)                                                                                              | 3           | 30                    |
   | Chat and improvements (each chat message, decision extraction, governance suggestion request and model-backed architecture change) | 30          | 500                   |
   | Scan                                                                                                                               | 5           | 50                    |
   | Bootstrap                                                                                                                          | 10          | 50                    |

   Each number is a setting: `QUOTA_USER_GENERATION`, `QUOTA_USER_CHAT`, `QUOTA_USER_SCAN`, `QUOTA_USER_BOOTSTRAP`, `QUOTA_GLOBAL_GENERATION`, `QUOTA_GLOBAL_CHAT`, `QUOTA_GLOBAL_SCAN`, `QUOTA_GLOBAL_BOOTSTRAP`. A missing or invalid value uses the number in the table, never "no limit".

3. **When the counter cannot be read or written.** Model calls paid by the operator, and scans, are refused with a 503, and the log carries an alert. Bootstrap is refused with a 503 when the counter cannot be read or written, the same as scans.
4. **Unchanged.** A loose-spec import still counts twice. A call with the user's own key is not counted. Counts stay in `quota.db` (ADR-0071).
5. **In place of the do-not-touch list.** A change to who is counted, how much, or what is exempt needs an amendment here.
6. **Sign-in.** GitHub sign-in is still not a paid entitlement. Plans and payment are a later decision.
7. **Exemption: add-on template suggestions.** The optional suggestion switched on by `JEV_TEMPLATE_SUGGEST` (off by default) is not counted by these limits. It uses its own key and is bounded by `JEV_DAILY_COST_CEILING_USD` and `JEV_MAX_CALLS_PER_GENERATION`.
8. **Bounded contexts.** A free account generates at most 12 bounded contexts at a time (setting `QUOTA_USER_CONTEXTS`; a missing or invalid value means 12, and it cannot exceed the pipeline's own limit of 64). This applies to manifest generation and spec conversion, the routes that call a paid model. Export, project generation from a manifest and bootstrap make no such call. Bootstrap keeps its earlier limit; the other two are limited by point 10.
9. **What a refusal costs.** A request that stops before any model call is not counted. A generation or conversion refused for having too many contexts is given back to the account once per account per day; when model calls were already made, it still counts toward the total for all accounts.
10. **Projects built without a metered call.** `POST /api/generate` and `POST /api/export/*` are limited per account and UTC day. The kind follows from the request: the ZIP and GitHub forms are exports, everything else on `/api/generate` is a project generation.

    | Kind               | Per account | All accounts together | Settings                                     |
    | ------------------ | ----------- | --------------------- | -------------------------------------------- |
    | Project generation | 50          | 1,000                 | `QUOTA_USER_PROJECT`, `QUOTA_GLOBAL_PROJECT` |
    | Export             | 10          | 200                   | `QUOTA_USER_EXPORT`, `QUOTA_GLOBAL_EXPORT`   |

    A missing or invalid value uses the number in the table. 0 closes the kind: every request of it is refused. There is no upper bound. The three routes also share a limit of 10 requests a minute per account. A request refused by a check before the build is not counted.

    A failed build is given back to the account and the total. For GitHub only when nothing can have been written (`manifest-invalid`, `invalid-target`, `repository-not-found`). An account gets back at most as many builds a day, per kind, as its limit; after that a failed build stays counted.

    **Unlike point 3, a counter that cannot be read or written lets these requests through**, with the limit per minute and an alert in the log. They spend no metered money (the suggestion of point 7 has its own ceiling), and export is how people take their work out.
