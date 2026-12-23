# Offline Discovery Inputs Plan (HXO14)

**Status:** PARTLY SHIPPED (checked 2026-12-23 at 0.20.0): #942 and #949 (HXO15, link and entity proposals from schema snapshots) and #946 (HXO16). SQL DDL input came with #966. Left: there is no reader for CSV or NDJSON sample exports, or for documents and notes.

Earlier status: plan · Date: 2026-11-29 · Tier 0 slice of the ontology package plan
(`docs/planning/2026-11-28_ontology-package-plan.md`, slices `HXO14`–`HXO16`).

## Summary

Offline discovery inputs are material a developer supplies from a source system
without connecting to it live:

- **schema dumps** — JSON Schema documents or a SQL DDL subset (`CREATE TABLE`
  / `CREATE INDEX` statements),
- **sample exports** — CSV or NDJSON rows from real tables,
- **documents** — Markdown or plain-text design notes describing entities,
  fields, and relationships.

The core invariant: **every item extracted from discovery material is a draft
proposal in a human-reviewed review file — never a direct edit to
`.architecture/ontology.yaml`.** Nothing in this pipeline writes to the
ontology; a person accepts, rejects, or edits each proposal, and only an
accepted proposal may flow into a later slice that modifies the ontology via
the normal codec path. This keeps discovery inputs at arm's length from the
trust boundary the ontology contract already enforces.

Alignment with the decisions `D1`–`D8`:

- **`D2` (generic compiler, no verticals)** — the discovery pipeline names no
  industry, vendor, or client. Parsers accept generic formats (JSON Schema,
  DDL, CSV/NDJSON, Markdown); no domain-specific packs ship in this
  repository.
- **`D5` (sibling ontology file)** — discovery proposals target the sibling
  `.architecture/ontology.yaml` referenced from the manifest, never the
  manifest itself; a repository without an ontology is unaffected.
- **`D1` (structured predicates)** — any invariant proposed from discovery is
  structured `{ scope, field, op, value }` data, not an expression string.
- **`D3` (provenance)** — every proposal carries provenance (source file,
  record path, citation) so a reviewer can trace it back to the input.
- **`D6` (migrations refuse destructive changes)** — proposals that would drop
  or narrow an existing ontology element are flagged for explicit human
  confirmation; the diff tooling in `HXO16` reports them, and the migration
  layer still refuses them without an explicit allow entry.
- **`D7` (third-party formats behind a port)** — a new export format is
  supported only through a boundary parser port with confirmed format and
  redistribution terms.
- **`D8` (tenant isolation)** — proposals never weaken tenant scoping; any
  discovered entity proposed into the ontology will carry `tenant_id` per the
  PostgreSQL target invariant.

## Open Decisions

| Id  | Decision              | Recommended Default                                                                                                                                                                                                                                                                                          | Status             |
| --- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------ |
| OD1 | Model access & egress | No model reads sample values; only structural metadata (table/column names, types, constraints, headings) may be inspected, and default extraction is deterministic and zero-model (opt-in local/approved endpoint only for unstructured notes).                                                             | Decided 2026-11-30 |
| OD2 | Input formats         | Schema dumps (JSON Schema / SQL DDL subset), sample exports (CSV / NDJSON — headers and inferred structural types only, values discarded at the boundary), and notes/docs (Markdown / plain text).                                                                                                           | Decided 2026-11-30 |
| OD3 | Review-file format    | Deterministic, code-point-sorted JSON (matching `serializeBriefJson` in `packages/ontology/src/core/WorkOrderTarget.ts`) at `.architecture/ontology.discovery-review.json` with explicit `status: "pending" \| "accepted" \| "rejected"`, `provenance` citation, and zero sample values.                     | Decided 2026-11-30 |
| OD4 | Size & budget bounds  | `MAX_DISCOVERY_FILES = 32`, `MAX_DISCOVERY_SOURCE_BYTES = 1_048_576`, `MAX_RECORDS_PER_FILE = 1_000`, `MAX_COLUMNS_PER_TABLE = 64`, `MAX_PROPOSALS = 128`, `MAX_EVIDENCE_PER_PROPOSAL = 8`, `MAX_STRING_LENGTH = 256`, `MAX_PARSE_BUDGET_MS = 2_000` — hostile-input limits aligned with `OntologyCodec.ts`. | Decided 2026-11-30 |
| OD5 | Follow-on slice split | `HXO15` implements deterministic link/entity proposal generation with evidence into the review file (no ontology mutation, no sample values); `HXO16` implements two-snapshot schema diffing (depends on `HXO13` + `HXO14`) reporting affected ontology elements.                                            | Decided 2026-11-30 |

These decisions are **Open**; a downstream slice must not assume a default
until it is accepted and recorded here as decided.

## Trust Boundary & Codec Rules

All offline inputs are **untrusted**, exactly like the ontology document
itself (`packages/ontology/src/core/OntologyCodec.ts`, `OntologyAst.ts`):

- Every value is decoded through **own-property checks only** — no inherited
  properties are read; dense-array checks refuse sparse and array-like input.
- **Prototype-polluting keys** (`__proto__`, `constructor`, `prototype`) are
  refused outright, per the codec's `POLLUTING_KEYS` rule.
- **Throwing getters and Proxy traps** on untrusted objects are contained: a
  read that throws is a typed refusal, never an exception escaping the parser.
- Every failure returns `Result<T, OntologyCodecError>` (`ok(...)` /
  `err(...)` from `OntologyAst.ts`) — **never throwing**. Error codes come
  from `OntologyCodecErrorCode` (`MALFORMED_ONTOLOGY`, `HOSTILE_INPUT`,
  `BOUNDS_EXCEEDED`, `UNSUPPORTED_TYPE`, ...); refusals echo at most a
  bounded, escaped fragment (`MAX_ECHO_LENGTH` / `safeEcho`).
- Unreadable files follow `OntologyFileReader` fail-closed semantics
  (`packages/ontology/src/core/OntologyDrift.ts`): only a genuine ENOENT is
  "missing"; `EACCES`/`EIO` and thrown reads are typed refusals, never
  silently skipped.
- Size and time bounds (`OD4`) are checked before allocation or iteration, in
  the same spirit as the codec's `MAX_*` cost bounds, so hostile input cannot
  exhaust the parse.
- **Sample values never persist.** CSV/NDJSON parsers extract headers and
  structural type inference only; cell values are discarded at the boundary
  and cannot appear in the review file, evidence, or any output.
- **Draft-only invariant**: extraction produces review-file drafts; no code
  path in `HXO15`/`HXO16` writes to `.architecture/ontology.yaml`.
- Paths are validated as safe relative paths (no traversal, no NUL, no
  backslash) before any read, matching `isSafeRelativePath` in
  `OntologyDrift.ts`.

## Refusals Specification for HXO15/HXO16

An unknown state is never treated as success. Every failure path below MUST
return the given typed `Result` and MUST have the named unit test as a
required deliverable of the implementing slice:

| Failure Path                                                                                               | Required Return (`Result` / `OntologyCodecError`)                | Named Test (for HXO15/HXO16 spec)                                  |
| ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| Failed or empty command (e.g. CLI/port invocation returns non-zero or empty stdout)                        | `err(OntologyCodecError("MALFORMED_ONTOLOGY", "command", ...))`  | `refuses failed or empty discovery command`                        |
| Unreadable file (e.g. `EACCES` / `EIO` from `OntologyFileReader`, never treated as missing)                | `err(OntologyCodecError("HOSTILE_INPUT", path, ...))`            | `refuses unreadable discovery file instead of treating as missing` |
| Malformed record (invalid JSON/CSV/DDL syntax or missing required fields)                                  | `err(OntologyCodecError("MALFORMED_ONTOLOGY", recordPath, ...))` | `refuses malformed discovery record with typed error`              |
| Non-array where an array is expected (or sparse/array-like input)                                          | `err(OntologyCodecError("MALFORMED_ONTOLOGY", fieldPath, ...))`  | `refuses non-array or sparse array in discovery input`             |
| `null` (or `undefined`) at document root or required object/field                                          | `err(OntologyCodecError("MALFORMED_ONTOLOGY", fieldPath, ...))`  | `refuses null root or required discovery field`                    |
| Throwing getter / Proxy trap on untrusted input object                                                     | `err(OntologyCodecError("HOSTILE_INPUT", fieldPath, ...))`       | `refuses throwing getter and proxy trap without throwing`          |
| Timeout (operation exceeds `MAX_PARSE_BUDGET_MS` or port deadline)                                         | `err(OntologyCodecError("BOUNDS_EXCEEDED", "timeout", ...))`     | `refuses discovery parse on timeout`                               |
| Exhausted budget (exceeds `MAX_DISCOVERY_SOURCE_BYTES`, `MAX_PROPOSALS`, or `MAX_RECORDS_PER_FILE`)        | `err(OntologyCodecError("BOUNDS_EXCEEDED", boundName, ...))`     | `refuses discovery input when size or node budget is exhausted`    |
| Missing optional port method (e.g. optional model/reader hook absent or `undefined` when required by mode) | `err(OntologyCodecError("UNSUPPORTED_TYPE", portMethod, ...))`   | `refuses missing optional port method when invoked`                |

The implementing slices must copy this table verbatim into their test
specifications so the contract and test names are inherited exactly.

## Follow-On Slices (`HXO15`, `HXO16`)

### HXO15 — Link/entity proposals with evidence

- **Depends on**: HXO14 (this plan).
- **Inputs**: discovery files accepted under `OD2` (schema dumps, sample
  exports read as headers/structural types only, notes/docs), bounded per
  `OD4`, read through the fail-closed reader semantics.
- **Outputs**: a `.architecture/ontology.discovery-review.json` file per
  `OD3` — deterministic, code-point-sorted JSON — containing proposed
  entities and links, each with `status: "pending"`, a `provenance` citation
  (source file, record/table path, heading or line reference), and up to
  `MAX_EVIDENCE_PER_PROPOSAL` evidence entries. **No ontology mutation and no
  sample values anywhere in the output.**
- **Deterministic snapshot expectations**: running the same discovery inputs
  twice yields byte-identical review files (sorted keys, stable ordering of
  proposals by provenance then name). The file is testable with golden
  snapshots like the emitter goldens.
- **Tests**: the nine named refusal tests above, plus golden-snapshot tests
  for the review file and a test asserting no discovered value string ever
  appears in the output.

### HXO16 — Two-snapshot schema diff

- **Depends on**: HXO13 (structured provenance) + HXO14 (this plan).
- **Inputs**: two schema snapshots (per `OD2` schema-dump formats), bounded
  per `OD4`.
- **Outputs**: a deterministic report of affected ontology elements — added,
  removed, or changed tables/columns mapped onto entities, properties, and
  links in `.architecture/ontology.yaml` (read-only). Destructive changes are
  flagged for explicit human confirmation per `D6`; the report never edits
  the ontology.
- **Deterministic snapshot expectations**: the diff of the same two snapshots
  is byte-stable (code-point-sorted JSON); diffing a snapshot with itself
  yields an empty report; the report is golden-snapshot testable.
- **Tests**: the nine named refusal tests above apply to both snapshot reads,
  plus golden-snapshot tests for the diff report.

## Out of Scope

- Industry-specific packs, templates, or fixtures for particular verticals
  (`D2`) — nothing here names a domain.
- Vendor connectors or live database access — discovery is strictly offline
  input material.
- Client data of any kind, including client-specific sample values or naming
  conventions (`D2`); fixtures stay generic.
- Any direct edit path from discovery output into
  `.architecture/ontology.yaml` — that is the draft-only invariant above.
- Any model access beyond the `OD1` opt-in provision for unstructured notes.
