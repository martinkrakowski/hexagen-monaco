# Rule Elicitation Workshop Templates (HXO24)

Status: plan · Date: 2026-11-30 · Tier 0 slice of the ontology package plan
(`docs/planning/2026-11-28_ontology-package-plan.md`, slice `HXO24`). It builds
on the offline discovery inputs plan
(`docs/planning/2026-11-29_offline-discovery-inputs-plan.md`, `OD1`–`OD5`) and
the brownfield ingestion plan
(`docs/planning/2026-11-30_brownfield-ingestion-plan.md`).

## Summary

Some business rules exist only in people's heads: who may approve what, when a
status may change, which values are never allowed together. Schema dumps and
import edges cannot show them. This plan defines a small set of workshop
templates that an engineer fills in with the client's staff, and a way to turn
a filled-in template into **candidate rules** in the discovery review file.
It adds no code; the importer is a later slice.

The core invariant is the one the discovery plan already fixes: **a candidate
rule is a pending draft in the review file, never an edit to the ontology.** A
person accepts, rejects or edits each one.

## Templates

Each template is a plain Markdown file with fixed headings, so it can be read
by a deterministic parser and by people. No template names a client, a vendor
or an industry (`D2`).

| Template      | Question it asks                                                    | Candidate rule it yields                                |
| ------------- | ------------------------------------------------------------------- | ------------------------------------------------------- |
| Invariants    | What must always be true about a record?                            | a required-property or allowed-values rule on an entity |
| Lifecycles    | Which states exist and which moves between them are allowed?        | an ordered set of allowed values plus transition notes  |
| Approvals     | Who must approve which change, and under what condition?            | a kinetic action with an approval requirement           |
| Access        | Who may see or change which group of properties?                    | a sensitivity group and the roles that may read it      |
| Relationships | How do these two kinds of record relate, and how many on each side? | a link with a cardinality                               |
| Exceptions    | When is a rule above waived, by whom, for how long?                 | an expiring waiver note attached to the candidate rule  |

A filled-in template carries, per rule: a short identifier, the element it
refers to (entity, property, link or action by name), the rule in one
sentence, who stated it (a role title, never a person's name), and the date.

## Output: candidate rules in the review file

Candidate rules use the review-file conventions of `OD3`:

- deterministic, code-point-sorted JSON in
  `.architecture/ontology.discovery-review.json`, beside entity and link
  proposals;
- `status: "pending" | "accepted" | "rejected"`, always starting `pending`;
- a `provenance` citation naming the template, the rule identifier and the
  heading, never free text copied from the room;
- no sample values and no personal data. The statement is the rule's wording,
  limited to `MAX_STRING_LENGTH`, and a role title instead of a name;
- bounds follow `OD4` (rules per file, string length, parse budget).

## Rules for the workshop itself

- Run it on the engineer's side: the filled-in templates stay in the engineer's
  clone and are never sent to a model unless the opt-in of `OD1` and decision
  `D14` is in force.
- Record what was said as a rule, not a transcript. Recordings and attendee
  lists are out of scope and are not stored.
- A rule nobody can name an owner for stays `pending`; the review step decides.
- Where a rule conflicts with the schema evidence (for example a lifecycle
  that lists a state no stored value uses), both are shown side by side in the
  review file and neither wins automatically.

## What this plan does not do

- It does not parse the templates (a later slice does, deterministically).
- It does not decide any rule's truth: acceptance is a person's.
- It does not create kinetic actions, approval gates or access groups in the
  ontology; those still arrive only through the normal codec path after
  acceptance.
- It does not provide domain packs (`D2`): the templates are generic.

## Slices this plan gates

| Slice | Deliverable                                                                                   | Depends on         |
| ----- | --------------------------------------------------------------------------------------------- | ------------------ |
| HXO26 | Tests-as-evidence importer: links test names and assertions to candidate rules from this file | this plan, `HXO15` |

## Risks

- Templates drift into free text: fixed headings and a refusal on unknown
  headings keep the parser honest.
- A stated rule is wrong or out of date: it stays `pending` with its date, and
  review is where it is challenged.
