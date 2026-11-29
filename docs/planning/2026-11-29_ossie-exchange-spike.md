# Spike: Apache Ossie Exchange (HXO12, Docs Only)

_Date: 2026-11-29. Slice: HXO12 in `docs/planning/2026-11-28_ontology-package-plan.md` (build order position after HXO11). Tier 1._

---

## 1. Context & Gate (D7)

This spike is the HXO12 slice: _"Spike: exchange with Apache Ossie (specification, licence, what cannot be expressed), before any build"_ (`docs/planning/2026-11-28_ontology-package-plan.md`, Slices table, line 150).

It is governed by **Decision D7** of that plan (line 26):

> A third-party format ships only behind `TargetEmitterPort`, after its format and redistribution terms are confirmed.

Consequences for this spike:

- **No code is produced.** No `.ts`, `.tsx`, or `.yaml` file is created or modified; no adapter is buildable; no test files are added.
- The spike exists to establish what is **known from this repository only**, and to enumerate the open questions and licence/redistribution confirmations a human must sign off before any emitter or decoder for the third-party format is written.
- Until that sign-off, HXO12 remains a **blocking gate**: nothing that touches Apache Ossie ships.

The relevant contract in this repository is:

- `packages/ontology/src/core/OntologyAst.ts` — the AST, `Result`/`Validated` types, and `OntologyCodecError`.
- `packages/ontology/src/core/TargetEmitterPort.ts` — the port a third-party target must implement: `emit(doc: Validated<OntologyDocument>): Result<readonly EmittedFile[], OntologyCodecError>`, accepting only `Validated<OntologyDocument>`.

---

## 2. Specification Status (Known vs. Unknown)

### 2.1 Established in this repository

What is verifiably present:

- The **HXO12 slice entry** in `docs/planning/2026-11-28_ontology-package-plan.md` (line 150) and **Decision D7** (line 26). Nothing else about Apache Ossie is asserted anywhere in the plan.
- **No Apache Ossie specification document, schema definition, example fixture, version file, or licence file is present in this repository.** The files read for this spike (`docs/planning/2026-11-28_ontology-package-plan.md`, `packages/ontology/src/core/OntologyAst.ts`, `packages/ontology/src/core/TargetEmitterPort.ts`, `packages/ontology/src/core/OntologyCodec.ts`, `packages/ontology/src/core/PostgresTargetEmitter.ts`, `packages/ontology/src/core/WorkOrderTarget.ts`, `packages/ontology/src/core/OntologyDrift.ts`, `.architecture/contexts/core/ontology/context.yaml`) contain no Ossie material.

Therefore: **this document asserts no fact about Apache Ossie's format, schema, version, or licence.** Everything below in §2.2 and §3 is an open question.

### 2.2 Open Questions for Human Confirmation

| #    | Question                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OQ-1 | What is the exact Apache Ossie project/artifact identity (upstream repository, artifact coordinates, releases) and the specification version to target? |
| OQ-2 | What serialization format does Apache Ossie use — JSON, YAML, XML, RDF, or another encoding?                                                            |
| OQ-3 | What schema primitives does an Ossie document carry (entities, relations, attributes, constraints, or a different decomposition)?                       |
| OQ-4 | Is the intended exchange **outbound-only** (HexaGen emits Ossie), **inbound-only** (Ossie is imported into HexaGen), or **bidirectional**?              |

Each of these must be answered from the upstream specification by a human before any code is designed.

---

## 3. Licence & Redistribution Terms to Confirm (D7)

Before any code lands — emitter, decoder, types, or fixtures — a human must confirm each of the following and record the confirmation (D7):

1. **SPDX licence identifier** of the Apache Ossie specification and any accompanying schema/artifacts, and which exact version that identifier applies to.
2. **`NOTICE` / attribution requirements**: whether generated artifacts, bundled artifacts, or spec-derived material in this repository must carry a `NOTICE` entry, copyright header, or other attribution text, and in what form.
3. **Permission to redistribute spec-derived TypeScript types** in this repository — i.e. whether type declarations transcribed from the Ossie specification may be committed here, and under what conditions.
4. **Permission to redistribute test fixtures** derived from the Ossie specification (sample documents, golden outputs) in this repository.
5. **Trademark / naming restrictions**: whether module, port, and target names may use the "Ossie" name (e.g. a `targetId` string), or whether a qualified naming convention is required.

If any item cannot be confirmed as permissive for this repository's licence, the adapter does not ship (D7 is a hard gate).

---

## 4. Expressiveness Mapping (HexaGen Ontology Contract vs. Apache Ossie)

This section maps what the HexaGen ontology contract can express (fully established from the repository sources) against what Apache Ossie may require (all marked **unknown** pending §2.2).

### 4.1 What `OntologyAst.ts` / `OntologyCodec.ts` can express

Established from `packages/ontology/src/core/OntologyAst.ts` and `packages/ontology/src/core/OntologyCodec.ts`:

| Capability                                                                                                                                                                                                                                                                                      | Source (established)                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `schema_version: "1.0"` fixed contract                                                                                                                                                                                                                                                          | `OntologyAst.ts` (`OntologyDocument.schema_version`); codec refuses other versions                                         |
| `access.roles`: role → sensitivity groups the role can read                                                                                                                                                                                                                                     | `OntologyAccess.roles` (`OntologyAst.ts`); roles mapped to `sensitivity_group` per Decision D3                             |
| Entities with `name`, `bounded_context`, `sensitivity_group`, `identity_keys`, `provenance`, `properties`                                                                                                                                                                                       | `OntologyEntity` (`OntologyAst.ts`)                                                                                        |
| Property types: `string \| uuid \| number \| boolean \| enum` (+ `enum_values`, `description`)                                                                                                                                                                                                  | `OntologyPropertyType`, `OntologyProperty`                                                                                 |
| Links: `one_to_one \| one_to_many \| many_to_one \| many_to_many` with a structured `join` (`from_field`/`to_field`)                                                                                                                                                                            | `OntologyCardinality`, `OntologyJoin`, `OntologyLink`                                                                      |
| Kinetic actions: `target`, `allowed_roles`, `payload`, structured `invariants`                                                                                                                                                                                                                  | `OntologyKineticAction`, `OntologyInvariant`                                                                               |
| Invariants are structured data: `{ scope, field, op, value }` with `op` in `eq, neq, gt, gte, lt, lte, in`; no string expression language anywhere                                                                                                                                              | Decision D1; `OntologyInvariantScope`, `OntologyInvariantOp`                                                               |
| Identifier safety: names must match `^[A-Za-z][A-Za-z0-9_]{0,62}$`                                                                                                                                                                                                                              | `IDENTIFIER_RE` (`OntologyCodec.ts`)                                                                                       |
| Explicit size bounds: `MAX_ENTITIES = 64`, `MAX_LINKS = 128`, `MAX_ACTIONS = 64`, `MAX_TOTAL_NODES = 512` (plus `MAX_FIELDS_PER_ENTITY = 64`, `MAX_ENUM_VALUES = 64`, `MAX_INVARIANTS = 32`, `MAX_STRING_LENGTH = 256`, and the serialize bounds `MAX_SERIALIZE_NODES` / `MAX_SERIALIZE_DEPTH`) | `OntologyCodec.ts` cost bounds; enforced by the codec and the emitter walk (`PostgresTargetEmitter.ts` `assertNotHostile`) |
| Typed refusal codes for every failure path                                                                                                                                                                                                                                                      | `OntologyCodecErrorCode` (`OntologyAst.ts`)                                                                                |

### 4.2 What HexaGen carries that third-party data/ontology formats typically do not

These are HexaGen-specific carriers; the **Ossie equivalents are unknown** (pending OQ-3):

| HexaGen carries                                                                                                                                                                                                  | Source                                                                    | Ossie equivalent |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------- |
| `bounded_context` tied to `.architecture/manifest.yaml` — a value not present in the manifest is refused (`UNKNOWN_BOUNDED_CONTEXT`)                                                                             | `OntologyEntity.bounded_context`; codec rules in the plan (lines 118–133) | **Unknown**      |
| `access.roles` + per-entity `sensitivity_group` (D3)                                                                                                                                                             | `OntologyAccess`, `OntologyEntity.sensitivity_group`                      | **Unknown**      |
| `kinetic_actions` with `allowed_roles`, `payload`, and structured `invariants` (D1)                                                                                                                              | `OntologyKineticAction`, `OntologyInvariant`                              | **Unknown**      |
| D8 tenant isolation: `tenant_id` is an invariant of the PostgreSQL target, and declared properties may not collide with the reserved columns `tenant_id`, `source_system`, `source_record_id`, `source_location` | Decision D8; `RESERVED_COLUMNS` (`PostgresTargetEmitter.ts`)              | **Unknown**      |
| Provenance strings per entity (D3)                                                                                                                                                                               | `OntologyEntity.provenance`                                               | **Unknown**      |

A mapping must decide, per item: whether Ossie has a counterpart, whether the counterpart is lossy, and whether unmapped HexaGen data is carried as an extension or dropped (dropping would be a refusal candidate, not a silent loss).

### 4.3 What an external format may contain that `OntologyAst.ts` v1.0 refuses or cannot represent

The Ossie specifics are **unknown** (pending OQ-2/OQ-3), but the following contract limitations are established and any Ossie mapping must hit them:

| Potential external construct                                   | HexaGen v1.0 behaviour                                                                                                                     |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Richer property types (dates, decimals, nested objects/arrays) | `OntologyPropertyType` allows only `string \| uuid \| number \| boolean \| enum`; anything else is refused (`UNSUPPORTED_TYPE`)            |
| Inheritance / subtyping between entities                       | Not representable in `OntologyEntity`; would need explicit refusal or a lossless lowering decided at design time                           |
| String expression languages for predicates or constraints      | Forbidden by D1 — structured data only; never accepted                                                                                     |
| Graphs exceeding the node budget                               | Refused with `BOUNDS_EXCEEDED` when `MAX_TOTAL_NODES = 512` (or a per-kind bound) is exceeded                                              |
| Cycles between entities                                        | **Allowed** — ontologies are graphs (plan, line 133); an exchange format that forbids cycles is a mapping consideration, not a HexaGen one |

### 4.4 Architectural boundary

- **Outbound emission** fits behind `TargetEmitterPort` (`packages/ontology/src/core/TargetEmitterPort.ts`): a pure, deterministic implementation receiving `Validated<OntologyDocument>` and returning `Result<readonly EmittedFile[], OntologyCodecError>` — the same shape as `PostgresTargetEmitter` (which never throws and re-gates every object with the injected `isProxy` detector before any reflection).
- **Inbound decoding** requires a hostile-input boundary codec in the style of `OntologyCodec.ts`: own-property reads only, dense arrays only, prototype-polluting keys refused, Proxy/throwing-accessor refusal via an injected `IsProxyDetector`, explicit bounds refused before allocation or iteration, typed `OntologyCodecError` with a bounded `safeEcho` fragment, and a `Validated<OntologyDocument>` (or the Ossie-side equivalent) as the only output. Unreadable input is a typed refusal, never a silent skip — the convention codified in `OntologyDrift.ts` (`OntologyDiskFileRead`: `exists: false` only for a genuine ENOENT; an unreadable file is a typed refusal).
- Which of the two (or both) is needed is open question OQ-4.

---

## 5. Refusal & Failure-Mode Contract for Any Future Adapter

Every failure path below must **fail closed** — an unknown state is never treated as success. Any future Apache Ossie emitter/decoder must implement the full table, matching the `## Refusals` contract of this spike's brief:

| #   | Failure mode                                                                                                                                                                 | Required behaviour (typed refusal)                                                                                       |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 1   | Failed or empty gate command                                                                                                                                                 | Refuse to commit/report; never treat a non-zero or empty/erroring gate as pass                                           |
| 2   | Unreadable input file                                                                                                                                                        | `err(OntologyCodecError("HOSTILE_INPUT", path, msg))` — never a silent `{ exists: false }` (per `OntologyDrift.ts`)      |
| 3   | Malformed record (non-plain object, missing required fields)                                                                                                                 | `err(OntologyCodecError("MALFORMED_ONTOLOGY", path, msg))`                                                               |
| 4   | Non-array or sparse/array-like value where a list is expected                                                                                                                | `err(OntologyCodecError("MALFORMED_ONTOLOGY", path, msg))`                                                               |
| 5   | `null` document or nested `null` node                                                                                                                                        | `err(OntologyCodecError("MALFORMED_ONTOLOGY", path, msg))`; `HOSTILE_INPUT` when encountered inside a validated AST walk |
| 6   | Throwing getter / Proxy trap                                                                                                                                                 | `err(OntologyCodecError("HOSTILE_INPUT", path, msg))`; the codec never throws                                            |
| 7   | Timed-out operation                                                                                                                                                          | Treated as failure; never treat partial output as converged                                                              |
| 8   | Budget exhausted (`MAX_ENTITIES`, `MAX_FIELDS_PER_ENTITY`, `MAX_LINKS`, `MAX_ACTIONS`, `MAX_TOTAL_NODES`, `MAX_STRING_LENGTH`, `MAX_SERIALIZE_NODES`, `MAX_SERIALIZE_DEPTH`) | `err(OntologyCodecError("BOUNDS_EXCEEDED", path, msg))` — refused before allocation or iteration                         |
| 9   | Missing `isProxy` detector or missing injected port method (`TargetEmitterPort.emit`, `OntologyFileReader`)                                                                  | `err(OntologyCodecError("HOSTILE_INPUT", path, msg))` — never silently skip the check                                    |
| 10  | Unverified external Apache Ossie fact                                                                                                                                        | Refuse to assert it; record it under §2.2 Open Questions (D7)                                                            |

---

## 6. Recommendation

1. **Keep HXO12 as a blocking gate under D7.** Do not write emitter or decoder code until every item in §2.2 and §3 is confirmed and recorded by a human.
2. **If approved after sign-off**, scope a follow-up slice with:
   - an **outbound** `TargetEmitterPort` implementation in `packages/ontology/src/core/` — pure, environment-agnostic, deterministic (byte-stable for a canonically normalised AST), `Result`-returning, never throwing, and re-gating every object with the injected `isProxy` detector;
   - and, **if inbound import is needed**, a separate hostile-input boundary codec enforcing the `OntologyCodec.ts` rules (own-property reads, dense arrays, prototype-pollution refusal, Proxy gate, explicit bounds, bounded echo) with explicit refusals for every unsupported construct listed in §4.3.
3. Any slice that follows must also carry the golden-snapshot determinism requirement of the plan (byte-stable output for the same input) and unit tests covering every refusal row in §5.
