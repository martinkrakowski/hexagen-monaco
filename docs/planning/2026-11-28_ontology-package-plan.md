# Plan: `@hexagen/ontology`, one domain ontology compiled to several targets

**Status:** PARTLY SHIPPED (checked 2026-12-23 at 0.20.0): HXO1 to HXO29, HXO31 and HXO33 to HXO35 are merged (first #931, last #981; HXO12, HXO14, HXO20 and HXO24 are documents), in `packages/ontology`, with HXO22 (#967) and HXO27 (#978) in `packages/sync`. Left: HXO30 (deferred until its trigger, D13) and HXO32 (not on `main`). The package is a library: no other workspace imports it yet. The Summary's "Not built yet: HXO17–HXO22" is out of date.

_Revised 2026-11-29 to match the code on `main`. Owner decisions D1–D4 were taken on 2026-11-28 and D5–D8 on 2026-11-29._

## Summary

This plan adds a workspace package, `packages/ontology`. It reads one domain ontology from `.architecture/ontology.yaml`, decodes it at the boundary into a validated AST, and compiles that AST through emitter ports into deterministic output files. The package is `@hexagen/ontology`.

On `main` (2026-11-30): HXO1–HXO11 and HXO13–HXO16 — the boundary codec, the PostgreSQL target, row-level security, MCP read and kinetic tools with approval gates, migrations, the preview, the drift check, the work-order target, answerability, certification, provenance, link proposals and source change detection. HXO12 is a docs-only spike. Not built yet: HXO17–HXO22.

The package follows the existing HexaGen layout:

- `core/` is environment-agnostic, with no Node, filesystem or network imports, so it runs the same way in the Monaco editor, in the browser and in the CLI;
- adapters live under `adapters/node` and `adapters/browser`.

## Decisions

| Id  | Decision                                                                                                                                                                                                                                                                                                                                                                                                                | Status                                                               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| D1  | Every predicate and field reference is structured data (`{ entity, field }`; `{ scope, field, op, value }` with `op` in `eq, neq, gt, gte, lt, lte, in`). There is no string expression language anywhere, and no emitter evaluates text.                                                                                                                                                                               | Decided 2026-11-28                                                   |
| D2  | The generic compiler and the contract schema live in this repository. Domain-specific packs (templates, connector adapters, fixtures for particular industries) live outside it. Nothing here names a vertical or a client; fixtures stay generic.                                                                                                                                                                      | Decided 2026-11-28                                                   |
| D3  | The ontology carries an explicit `access` model: a claim mapping plus roles mapped to sensitivity groups. Every entity carries provenance (source system, source record id, source location) into the generated schema.                                                                                                                                                                                                 | Decided 2026-11-28                                                   |
| D4  | A work-order target emits one frozen implementation brief per kinetic action and per external connector.                                                                                                                                                                                                                                                                                                                | Decided 2026-11-28                                                   |
| D5  | The ontology is a sibling file, `.architecture/ontology.yaml`, referenced from the manifest, so manifests without an ontology are unchanged.                                                                                                                                                                                                                                                                            | Decided 2026-11-29                                                   |
| D6  | Migrations across ontology versions are generated from the AST diff and refuse destructive changes without an explicit `allow_destructive` entry per field.                                                                                                                                                                                                                                                             | Decided 2026-11-29                                                   |
| D7  | A third-party format ships only behind `TargetEmitterPort`, after its format and redistribution terms are confirmed.                                                                                                                                                                                                                                                                                                    | Decided 2026-11-29                                                   |
| D8  | Tenant isolation: every generated entity table carries `tenant_id`, and every RLS policy keys on the tenant claim. This is an invariant of the PostgreSQL target, not a manifest option.                                                                                                                                                                                                                                | Decided 2026-11-29; the column is on `main`, policies come with HXO4 |
| D9  | Brownfield ingestion is language-neutral and zero-model: client systems enter through structural inputs (SQL DDL, schema JSON, later API specs) and per-language import-edge extractors that consume a client-generated SCIP index rather than bundled parsers. Sample values are dropped at the boundary; all drafts go to the review file. Extractors run locally on the engineer's clone.                            | Decided 2026-11-30                                                   |
| D10 | Legacy tables without `tenant_id`: generated read tools target a mirror or views that add the tenant column; D8 is never weakened.                                                                                                                                                                                                                                                                                      | Decided 2026-11-30                                                   |
| D11 | First HXO22 language: the first real engagement's language, otherwise Python. API-spec inputs (OpenAPI, protobuf, GraphQL) wait until HXO21 has merged.                                                                                                                                                                                                                                                                 | Decided 2026-11-30                                                   |
| D12 | Blast-radius blocking (HXO23): a change that widens access, removes an approval gate, is destructive, or weakens `tenant_id`/RLS is blocked; everything else is reported. A block is overridden only by the client approver plus one maintainer, with a reason and an expiry, written to the audit log.                                                                                                                 | Decided 2026-11-30                                                   |
| D13 | Second database target: SQL Server first (HXO30), started only once two engagements need it; then MySQL; Snowflake read-only; Oracle not planned. Until then, D10 mirrors and views.                                                                                                                                                                                                                                    | Decided 2026-11-30                                                   |
| D14 | Model reading of client notes (OD1 opt-in) is off by default, proposal-only when on, and requires a signed data-handling agreement.                                                                                                                                                                                                                                                                                     | Decided 2026-11-30                                                   |
| D15 | Unknown import edges (a language an extractor does not cover) are never read as "no dependents": the change goes to the report tier and needs human sign-off (HXO27).                                                                                                                                                                                                                                                   | Decided 2026-11-30                                                   |
| D16 | Engagement environment: each client gets one dedicated VPS with its own Postgres database, running the MCP and agentic services. Existing systems are read in place from that VPS with read-only roles; client data never leaves the VPS or the client's source systems, and clients are not migrated. New clients get a new database on the VPS. The engagement ends in a handover (HXO29) or a maintenance agreement. | Decided 2026-11-30                                                   |

## Contract (`.architecture/ontology.yaml`, `schema_version: "1.0"`)

The types in `packages/ontology/src/core/OntologyAst.ts` are the contract. The package ships no parser: the caller injects one into `decodeOntologySource`, and passes the known bounded contexts. The golden fixture, as JSON:

```json
{
  "schema_version": "1.0",
  "access": {
    "roles": {
      "owner": ["general", "restricted"],
      "finance_clerk": ["general"]
    }
  },
  "entities": [
    {
      "name": "Customer",
      "bounded_context": "intake",
      "sensitivity_group": "general",
      "identity_keys": ["email"],
      "provenance": ["seed"],
      "properties": {
        "id": { "type": "uuid" },
        "email": { "type": "string" },
        "display_name": { "type": "string" },
        "is_active": { "type": "boolean" }
      }
    },
    {
      "name": "Project",
      "bounded_context": "projects",
      "sensitivity_group": "restricted",
      "identity_keys": ["project_code"],
      "provenance": ["seed"],
      "properties": {
        "id": { "type": "uuid" },
        "project_code": { "type": "string" },
        "title": { "type": "string" },
        "status": { "type": "enum", "enum_values": ["open", "closed"] },
        "budget": { "type": "number" }
      }
    }
  ],
  "links": [
    {
      "name": "HAS_PROJECT",
      "from": "Customer",
      "to": "Project",
      "cardinality": "many_to_many",
      "join": { "from_field": "id", "to_field": "id" }
    }
  ],
  "kinetic_actions": [
    {
      "name": "stage_invoice_entry",
      "bounded_context": "billing",
      "target": "Project",
      "allowed_roles": ["owner", "finance_clerk"],
      "payload": {
        "invoice_ref": { "type": "string" },
        "amount": { "type": "number" }
      },
      "invariants": [
        {
          "scope": "target",
          "field": "status",
          "op": "neq",
          "value": "closed"
        },
        { "scope": "entity", "field": "amount", "op": "gt", "value": 0 }
      ]
    }
  ]
}
```

- An invariant with `scope: entity` names a payload field; `scope: target` names a field of the target entity.
- `provenance` is a list of strings.

### Not in the contract yet

| Addition                                                             | Arrives with |
| -------------------------------------------------------------------- | ------------ |
| `access.claim_mapping` (tenant and role claims)                      | HXO4         |
| Human-approval flag on kinetic actions                               | HXO6         |
| Structured provenance (connector, table or document set, key column) | HXO13        |
| Certification status                                                 | HXO11        |

An optional addition keeps `schema_version: "1.0"` while no other workspace package depends on this one. Each addition updates the types, decoder, normaliser and serialiser together, because a field they do not know is not carried through.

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

| Id    | Slice                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Depends      | Tier |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ---- |
| HXO1  | Package scaffold, `OntologyAst.ts`, `OntologyCodec.ts` (the rules above), golden Customer/Project fixture, unit tests including the hostile-input cases                                                                                                                                                                                                                                                                                                 | —            | 2    |
| HXO2  | PostgreSQL target, part 1: Drizzle schema and Zod contracts, with byte-stable golden snapshots                                                                                                                                                                                                                                                                                                                                                          | HXO1         | 2    |
| HXO3  | Browser preview adapter for the editor                                                                                                                                                                                                                                                                                                                                                                                                                  | HXO1         | 1    |
| HXO4  | Row-level security from `access` and D8                                                                                                                                                                                                                                                                                                                                                                                                                 | HXO2, D8     | 2    |
| HXO5  | MCP read tools with provenance citations                                                                                                                                                                                                                                                                                                                                                                                                                | HXO2         | 2    |
| HXO6  | Kinetic tools and human-approval gates from `kinetic_actions`                                                                                                                                                                                                                                                                                                                                                                                           | HXO5         | 2    |
| HXO7  | Drift check: generated ontology output covered by `sync:check`                                                                                                                                                                                                                                                                                                                                                                                          | HXO2         | 1    |
| HXO8  | Work-order target (D4)                                                                                                                                                                                                                                                                                                                                                                                                                                  | HXO1         | 1    |
| HXO9  | Schema-version diff and migrations (D6)                                                                                                                                                                                                                                                                                                                                                                                                                 | HXO2, D6     | 2    |
| HXO10 | Answerability check: a pure report of which structured references (entity, field, link, action) are covered, missing or not readable by a role. No natural language and no model calls                                                                                                                                                                                                                                                                  | HXO1         | 2    |
| HXO11 | Certification status (`draft`, `certified`; absent means draft) on entities, properties, links and actions; a changed certified element returns to draft; optionally only certified actions yield work orders                                                                                                                                                                                                                                           | HXO8         | 2    |
| HXO12 | Spike: exchange with Apache Ossie (specification, licence, what cannot be expressed), before any build                                                                                                                                                                                                                                                                                                                                                  | D7           | 1    |
| HXO13 | Structured provenance                                                                                                                                                                                                                                                                                                                                                                                                                                   | HXO1         | 2    |
| HXO14 | Plan for offline discovery inputs: schema dumps, sample exports, documents and notes. Anything read from documents or notes becomes a draft that a person accepts, never a direct edit to the ontology. The plan decides whether a model may read the material and where it may be sent                                                                                                                                                                 | —            | 0    |
| HXO15 | Link proposals with evidence from offline inputs, written to a review file and never straight into the ontology; sample values never appear in output                                                                                                                                                                                                                                                                                                   | HXO14        | 2    |
| HXO16 | Source change detection: diff two schema snapshots and report the affected elements                                                                                                                                                                                                                                                                                                                                                                     | HXO13, HXO14 | 2    |
| HXO17 | Change plan with blast radius: for an ontology change (two `ontology.yaml` versions), a pure, byte-stable report of every generated artefact, RLS policy, MCP tool, kinetic action, work order and certified element the change touches, and the new consequences it introduces (a widened access group, a new destructive migration, an action that loses its approval gate). Read-only; it runs before HXO9's migration and refuses nothing by itself | HXO9, HXO11  | 2    |
| HXO18 | Re-checkable certificates: when an element is certified (HXO11), write a certificate naming the ontology digest, the element, the checks that passed and their inputs' digests. A standalone verifier re-runs those checks offline and reports `valid`, `stale` (the element changed) or `invalid`. No signing key in this slice                                                                                                                        | HXO11, HXO13 | 2    |
| HXO19 | Shape checks on sample inputs: derive declarative shapes (required properties, types, cardinality, allowed values, link targets) from `ontology.yaml` and check an offline sample export against them, reporting counts and element references only. Sample values never appear in output; nothing is sent to a model or the network                                                                                                                    | HXO14        | 2    |
| HXO20 | Brownfield ingestion plan (D9–D11): inputs, the neutral intermediate (`SchemaSnapshot`, `observed.json` edges), what hexagen delivers for a non-TypeScript client and what it does not                                                                                                                                                                                                                                                                  | HXO14        | 0    |
| HXO21 | SQL DDL subset to `SchemaSnapshot` (Node adapter, bounded per OD4), plus entity proposals (not only links) into the review file                                                                                                                                                                                                                                                                                                                         | HXO15, HXO20 | 2    |
| HXO22 | `ImportEdgeExtractorPort` for `observe`: a SCIP-index adapter emitting `observed.json` edges, first language per D11, so `contract check` resolves non-TypeScript slices                                                                                                                                                                                                                                                                                | HXO20        | 2    |
| HXO23 | Tiered blast-radius policy (D12): block list plus a logged, expiring override                                                                                                                                                                                                                                                                                                                                                                           | HXO17        | 2    |
| HXO24 | Rule-elicitation workshop templates that emit candidate rules with provenance into the review file                                                                                                                                                                                                                                                                                                                                                      | HXO14        | 0    |
| HXO25 | Stored-procedure signature extractor: name, parameters and tables touched, never bodies; proposals only                                                                                                                                                                                                                                                                                                                                                 | HXO21        | 2    |
| HXO26 | Tests-as-evidence importer: links test names and assertions to candidate rules                                                                                                                                                                                                                                                                                                                                                                          | HXO24        | 2    |
| HXO27 | Extractor coverage flag and explicit unknown-edge semantics (D15)                                                                                                                                                                                                                                                                                                                                                                                       | HXO17, HXO22 | 2    |
| HXO28 | Read-only profile: a configuration preset that emits no kinetic tools                                                                                                                                                                                                                                                                                                                                                                                   | HXO6         | 1    |
| HXO29 | Handover pack: export the ontology, generated output and runbook, with a restore test                                                                                                                                                                                                                                                                                                                                                                   | HXO18        | 2    |
| HXO30 | SQL Server target behind `TargetEmitterPort` (D13; deferred until its trigger)                                                                                                                                                                                                                                                                                                                                                                          | D13          | 2    |
| HXO31 | Supabase-hosted source as a known brownfield input, read in place from the client VPS (D16) with a read-only role, never privileged keys: the `auth` schema, RLS policies and storage buckets into `SchemaSnapshot`, mapping `auth.users` and `auth.uid()` policies to tenancy and access proposals in the review file                                                                                                                                  | HXO21, D16   | 2    |
| HXO32 | Per-client engagement environment (D16): Terraform plus bootstrap for a dedicated VPS with Postgres, the MCP services, backups, network ingress and egress rules and monitoring; repeatable, and the target HXO29 restores into                                                                                                                                                                                                                         | D16, HXO28   | 2    |
| HXO33 | Branch-per-proposal for kinetic writes: an agent's kinetic action writes to a per-proposal Postgres schema; the approver sees a typed row diff and merges or discards it; RLS and D8 apply on the branch as on main                                                                                                                                                                                                                                     | HXO23        | 2    |
| HXO34 | `plan` / `apply` for ontology deploys: `plan` emits the migration, RLS policy and MCP tool diff (from HXO17) with a deployment id; `apply` runs it with a journal so an interrupted apply resumes or rolls back by id                                                                                                                                                                                                                                   | HXO17, HXO32 | 2    |
| HXO35 | Agent access introspection: a read-only MCP tool that returns what the calling agent may read, propose and execute (from the `access` model), plus a versioned operator skill export generated from the ontology                                                                                                                                                                                                                                        | HXO28        | 1    |

Build order for HXO10–HXO16: 10, 11, 12, 14, 13, 15, 16. HXO17–HXO35: 19, 20, 28, 32, 24, 17, 18, 21, 31, 22, 23, 26, 25, 27, 29, 35, 34, 33; HXO30 waits for D13's trigger.

HXO17–HXO19 (added 2026-11-30) borrow three ideas from a review of an RDF/OWL ontology-governance tool: a plan step that shows a change's reach before it lands, certificates a later run can re-check, and shape validation of sample data. They stay inside this package's YAML model; no RDF/OWL dependency is added.

Every slice ships byte-stable output for the same input, and golden snapshot tests that fail on any change to the output.

## Out of scope

Domain packs, connector adapters for particular products, and any client material: they live outside this repository (D2).
