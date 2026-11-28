# Plan: `@hexagen-monaco/ontology`, one domain ontology compiled to several targets

*Draft, 2026-11-28. Owner decisions D1–D4 were taken on 2026-11-28; D5–D8 are open.*

## Summary

This plan adds a workspace package, `packages/ontology`. It reads one domain ontology from `.architecture/ontology.yaml`, decodes it at the boundary into a validated AST, and compiles that AST through emitter ports into deterministic output files. The first production target is a PostgreSQL schema (Drizzle), Zod contracts and MCP tool stubs. A discovery-format target and a work-order target follow.

The package follows the existing HexaGen layout:
- `core/` is environment-agnostic, with no Node, filesystem or network imports, so it runs the same way in the Monaco editor, in the browser and in the CLI;
- adapters live under `adapters/node` and `adapters/browser`.

## Decisions

| Id | Decision | Status |
|----|----------|--------|
| D1 | Every predicate and field reference is structured data (`{ entity, field }`; `{ scope, field, op, value }` with `op` in `eq, neq, gt, gte, lt, lte, in`). There is no string expression language anywhere, and no emitter evaluates text. | Decided 2026-11-28 |
| D2 | The generic compiler and the contract schema live in this repository. Domain-specific packs (templates, connector adapters, fixtures for particular industries) live outside it. Nothing here names a vertical or a client; fixtures stay generic. | Decided 2026-11-28 |
| D3 | The ontology carries an explicit `access` model: a claim mapping plus roles mapped to sensitivity groups. Every entity carries provenance (source system, source record id, source location) into the generated schema. | Decided 2026-11-28 |
| D4 | A work-order target emits one frozen implementation brief per kinetic action and per external connector. | Decided 2026-11-28 |
| D5 | Where the ontology schema sits in HexaGen's manifest contract: a sibling `ontology.yaml` versus a section of `manifest.yaml`. Recommended: a sibling file, referenced from the manifest, so manifests without an ontology are unchanged. | Open |
| D6 | Migrations across `schema_version`: a generated Drizzle migration from the v1→v2 AST diff, versus regeneration plus a hand-written migration. Recommended: generated, refusing destructive changes without an explicit `allow_destructive` entry per field. | Open |
| D7 | Discovery-format target: whether to ship a third-party discovery format at all. Recommended: only behind `TargetEmitterPort`, after its format and redistribution terms are confirmed. | Open |
| D8 | Tenant isolation: every generated entity table carries `tenant_id`, and every RLS policy keys on the tenant claim. This is an invariant of the PostgreSQL target, not a manifest option. | Recommended; confirm |

## Contract (`.architecture/ontology.yaml`, schema version 1)

```yaml
schema_version: 1
ontology_id: client-matter-core

access:
  claim_mapping:
    tenant_claim: app.current_tenant
    role_claim: app.caller_role
  roles:
    managing_partner: [general, litigation, billing]
    paralegal: [general, litigation]
    billing_clerk: [general, billing]

entities:
  - name: Client
    bounded_context: intake
    sensitivity_group: general
    identity_keys: [email]
    provenance:
      - { source_connector: postgres, source_table: public.clients, primary_key_column: client_uuid }
    properties:
      email: { type: string, required: true }
      full_name: { type: string, required: true }

  - name: Matter
    bounded_context: legal-ops
    sensitivity_group: litigation
    identity_keys: [matter_number]
    provenance:
      - { source_connector: postgres, source_table: public.matters, primary_key_column: matter_uuid }
      - { source_connector: documents, document_set: matter-documents }
    properties:
      matter_number: { type: string, required: true }
      client_id: { type: uuid, required: true }
      status: { type: enum, values: [open, closed], required: true }

links:
  - name: HAS_MATTER
    from: Client
    to: Matter
    cardinality: one_to_many
    join:
      left: { entity: Client, field: id }
      op: eq
      right: { entity: Matter, field: client_id }

kinetic_actions:
  - name: stage_billing_entry
    bounded_context: billing
    target_entity: Matter
    allowed_roles: [managing_partner, billing_clerk]
    requires_hitl: true
    payload:
      amount: { type: number, required: true }
    invariants:
      - { scope: payload, field: amount, op: gt, value: 0 }
      - { scope: target, field: status, op: neq, value: closed }
```

## Codec rules (the boundary)

The ontology is untrusted input to a generator that writes SQL and TypeScript. The decoder returns `Validated<OntologyDocument>` or a typed refusal, following the hostile-input rules already used by `packages/sync`: own-property reads only, dense arrays only, prototype-polluting keys refused, and explicit size bounds.

A refusal carries a typed code and never echoes input beyond a bounded, escaped fragment. It is returned when:
- a `bounded_context` is not in `manifest.yaml`;
- a role in `allowed_roles` is not in `access.roles`, or a sensitivity group no role can read;
- a predicate or join names an entity or field that does not exist;
- `op` does not fit the field's type, for example `gt` on an enum or `string`, or `in` without a list;
- `value` does not fit the field's type or enum values;
- a link is dangling, a name is duplicated, or a cardinality contradicts its join;
- an identifier is not a safe SQL or TypeScript identifier (`^[A-Za-z][A-Za-z0-9_]{0,62}$`);
- any size bound is exceeded.

Cycles between entities are allowed: ontologies are graphs.

## Slices

| Id | Slice | Depends | Tier |
|----|-------|---------|------|
| HXO1 | Package scaffold, `OntologyAst.ts`, `OntologyCodec.ts` (the rules above), golden Client/Matter fixture, unit tests including the hostile-input cases | — | 2 |
| HXO2 | PostgreSQL target, part 1: Drizzle schema and Zod contracts, with byte-stable golden snapshots | HXO1 | 2 |
| HXO3 | Browser preview adapter for the editor | HXO1 | 1 |
| HXO4 | Row-level security from `access` and D8 | HXO2, D8 | 2 |
| HXO5 | MCP read tools with provenance citations | HXO2 | 2 |
| HXO6 | Kinetic tools and human-approval gates from `kinetic_actions` | HXO5 | 2 |
| HXO7 | Drift check: generated ontology output covered by `sync:check` | HXO2 | 1 |
| HXO8 | Work-order target (D4) | HXO1 | 1 |
| HXO9 | Schema-version diff and migrations (D6) | HXO2, D6 | 2 |

Every slice ships byte-stable output for the same input, and golden snapshot tests that fail on any change to the output.

## Out of scope

Domain packs, connector adapters for particular products, and any client material: they live outside this repository (D2).
