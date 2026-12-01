// packages/ontology/src/core/TestEvidenceProposals.ts
//
// HXO26: pure, environment-agnostic tests-as-evidence importer. Caller-
// supplied structured test records (`{ file, title, assertions }` — plain
// strings only, NEVER arbitrary source code) are decoded through the
// allowlist-only hostile-input boundary and linked to elements of a
// `Validated<OntologyDocument>` by exact-name matching, producing `pending`
// candidate-rule proposals serialized into a deterministic, code-point-sorted
// review document. ZERO `node:*`, filesystem, or network imports — this file
// is portable to a browser, a worker, or a Node process (layer rule: core/ is
// pure).
//
// Trust boundary (mirrors `LinkProposals.ts`):
// - every untrusted read goes through `readOwnDataProperty` /
//   `readDenseArray` / `readBoundedString`; `readPlainObject` is NEVER called
//   on untrusted records because it copies every own key,
// - unknown fields (`sample_values`, `fixtures`, `body`, `snapshot`, ...) are
//   never read, never invoked, and never copied,
// - sample values and literals inside assertion and title text are dropped
//   AT the boundary: they never surface in errors, proposals, or serialized
//   output,
// - evidence cites only `file` and `title` — never assertion payloads,
// - the codec NEVER throws: it returns a typed `Result`.

import {
  err,
  isValidated,
  ok,
  markValidated,
  OntologyCodecError,
  type IsProxyDetector,
  type OntologyDocument,
  type Result,
  type Validated,
} from "./OntologyAst.js";
import {
  compareCodePoint,
  MAX_STRING_LENGTH,
  readBoundedString,
  readDenseArray,
  readOwnDataProperty,
  proxyGate,
  safeEcho,
} from "./OntologyCodec.js";
import {
  buildClock,
  checkBudget,
  DISCOVERY_DATA_ONLY_NOTICE,
  LINK_PROPOSAL_REVIEW_TARGET,
  MAX_EVIDENCE_PER_PROPOSAL,
  MAX_PARSE_BUDGET_MS,
  MAX_PROPOSALS,
  refusePollutingOwnKeys,
  validateOptions,
  type DecodeClock,
} from "./LinkProposals.js";
import { serializeBriefJson } from "./WorkOrderTarget.js";

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/** Hard cap on test records per decoded bundle. */
export const MAX_TEST_RECORDS = 64;

/** Hard cap on assertions per test record. */
export const MAX_ASSERTIONS_PER_TEST = 16;

/** Hard cap on any single untrusted string in a test record. */
export const MAX_TEST_STRING_LENGTH = MAX_STRING_LENGTH;

/**
 * Hard cap on rule proposals emitted by one `proposeRulesFromTests` run
 * (shared bound with the discovery link/entity proposal cap).
 */
export const MAX_RULE_PROPOSALS = MAX_PROPOSALS;

// ---------------------------------------------------------------------------
// Input / output AST
// ---------------------------------------------------------------------------

/** One structured test record: plain strings only, no source code. */
export interface TestEvidenceRecord {
  /** Test file path (bounded string). */
  readonly file: string;
  /** Test title (bounded string). */
  readonly title: string;
  /** Assertion descriptions (bounded strings, literals stripped). */
  readonly assertions: readonly string[];
}

/** A decoded bundle of structured test records. */
export interface TestEvidenceBundle {
  /** Caller-supplied source identifier for provenance. */
  readonly source: string;
  readonly records: readonly TestEvidenceRecord[];
}

export type TestRuleTargetKind = "entity" | "property" | "link" | "action";

/** Deterministic citation of where a rule was observed. */
export interface TestRuleEvidence {
  readonly file: string;
  readonly title: string;
}

export type TestRuleStatus = "pending" | "accepted" | "rejected";

export interface TestRuleProvenance {
  /** Test bundle source identifier the proposal was derived from. */
  readonly source: string;
  /** Bounded path of the observation inside the bundle. */
  readonly path: string;
}

export interface TestRuleProposal {
  readonly target_kind: TestRuleTargetKind;
  readonly target_name: string;
  /** Owning entity for property targets. */
  readonly entity_name?: string;
  readonly evidence: readonly TestRuleEvidence[];
  readonly status: TestRuleStatus;
  readonly provenance: TestRuleProvenance;
}

export interface TestRuleProposalReviewDocument {
  readonly schema_version: "1.0";
  readonly target: string;
  readonly data_only_notice: string;
  readonly proposals: readonly TestRuleProposal[];
}

export interface TestEvidenceDecodeOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy?: IsProxyDetector;
  /** Injected monotone clock for the parse-budget wall (defaults to `Date.now`). */
  readonly now?: () => number;
}

export interface ProposeRulesFromTestsOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy: IsProxyDetector;
  /** Injected monotone clock for the parse-budget wall (defaults to `Date.now`). */
  readonly now?: () => number;
}

// ---------------------------------------------------------------------------
// Boundary helpers
// ---------------------------------------------------------------------------

/**
 * Complete numeric-literal forms: radix prefixes with their digit alphabets
 * (`0x…`, `0b…`, `0o…`), decimals with optional fraction, exponent, `_`
 * separators, and the BigInt `n` suffix. The look-around pair keeps the
 * word-boundary semantics of the previous decimal-only pattern (a digit
 * embedded in an identifier such as `email2` is NOT a literal) while closing
 * the gaps a `\b`-anchored pattern cannot cover: there is no word boundary
 * between the digits of `0xDEADBEEF` and the following `D`, or between `1`
 * and the exponent letter of `1e10`, so those forms survived the old regex.
 */
const NUMERIC_LITERAL_RE =
  /(?<![A-Za-z0-9_])(?:0[xX][0-9a-fA-F][0-9a-fA-F_]*|0[bB][01][01_]*|0[oO][0-7][0-7_]*|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?n?|\.\d[\d_]*(?:[eE][+-]?\d[\d_]*)?n?)(?![A-Za-z0-9_])/g;

/**
 * Redact the remainder of a text after the FIRST unmatched quote opener:
 * once every closed quoted string has been replaced by a quote-free
 * `<string>` placeholder, any surviving `"`, `'` or backtick is an opener
 * whose closer is missing (e.g. `value is "SECRET`) — everything from it to
 * the end of the text is a sample value and is dropped, so a truncated
 * literal can never survive into the decoded AST.
 */
function redactUnmatchedQuoteTail(text: string): string {
  let cut = -1;
  for (const quote of ['"', "'", "`"] as const) {
    const index = text.indexOf(quote);
    if (index !== -1 && (cut === -1 || index < cut)) cut = index;
  }
  if (cut === -1) return text;
  return `${text.slice(0, cut)}<string>`;
}

/**
 * Drop sample values and literals inside an assertion or title string BEFORE
 * the value is stored in the decoded AST: quoted strings become `<string>`,
 * numbers become `<number>`, booleans become `<boolean>`, nullish literals
 * become `<null>`, and the remainder after an unmatched quote opener is
 * redacted. Structural placeholders only — no sample value survives.
 */
function stripSampleLiterals(text: string): string {
  return redactUnmatchedQuoteTail(
    text
      .replace(/"(?:[^"\\]|\\.)*"/g, "<string>")
      .replace(/'(?:[^'\\]|\\.)*'/g, "<string>")
      .replace(/`(?:[^`\\]|\\.)*`/g, "<string>")
      .replace(/\b(?:true|false)\b/g, "<boolean>")
      .replace(/\b(?:null|undefined)\b/g, "<null>")
      .replace(NUMERIC_LITERAL_RE, "<number>"),
  );
}

/**
 * Validate an untrusted container that must be a plain (non-array) object:
 * the Proxy gate runs BEFORE any reflection, primitives and arrays are
 * refused, and own prototype-polluting keys are refused before any read.
 */
function readTestObjectContainer(
  value: unknown,
  path: string,
  isProxy: IsProxyDetector | undefined,
): Result<object> {
  // Fail-closed Proxy gate BEFORE Array.isArray / prototype reads.
  const gate = proxyGateFirst(value, path, isProxy);
  if (!gate.success) return gate;
  if (value === null || typeof value !== "object") {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `expected a plain object at ${path}, got ${value === null ? "null" : typeof value}`,
      ),
    );
  }
  if (Array.isArray(value)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `expected a plain object at ${path}, got an array`,
      ),
    );
  }
  const polluting = refusePollutingOwnKeys(value, path);
  if (!polluting.success) return polluting;
  return ok(value);
}

/** Proxy-gate a value, wrapping the `null`-means-proceed convention. */
function proxyGateFirst(
  value: unknown,
  path: string,
  isProxy: IsProxyDetector | undefined,
): Result<null> {
  if (
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    return ok(null);
  }
  if (typeof isProxy !== "function") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `no proxy detector supplied; refusing an object at ${path}`,
      ),
    );
  }
  let refused: boolean;
  try {
    refused = isProxy(value) === true;
  } catch {
    refused = true;
  }
  if (refused) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `refusing a Proxy at ${path}`,
      ),
    );
  }
  return ok(null);
}

/** Read ONE required own data property (absent is a MALFORMED refusal). */
function readRequiredField(
  container: object,
  key: string,
  path: string,
  isProxy: IsProxyDetector | undefined,
): Result<unknown> {
  const value = readOwnDataProperty(container, key, path, isProxy);
  if (!value.success) return value;
  if (value.value === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `missing required field "${key}" at ${path}`,
      ),
    );
  }
  return ok(value.value);
}

// ---------------------------------------------------------------------------
// decodeTestEvidenceBundle
// ---------------------------------------------------------------------------

/**
 * Decode caller-supplied structured test records through the allowlist-only
 * hostile-input boundary. Only `source`, each record's `file` / `title`, and
 * each record's `assertions` array are ever read; unknown fields such as
 * `sample_values`, `fixtures`, `body` or `snapshot` are ignored and never
 * read, invoked, or copied. Literals inside assertion strings and titles are
 * stripped to structural placeholders AT the boundary.
 */
export function decodeTestEvidenceBundle(
  raw: unknown,
  options: TestEvidenceDecodeOptions,
): Result<Validated<TestEvidenceBundle>> {
  const validatedOptions = ((): ReturnType<typeof validateOptions> => {
    try {
      return validateOptions(options, "decodeTestEvidenceBundle.options", true);
    } catch {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          "decodeTestEvidenceBundle.options",
          "rejected hostile options",
        ),
      );
    }
  })();
  if (!validatedOptions.success) return validatedOptions;
  const isProxy = validatedOptions.value.isProxy;
  // The options bag itself is untrusted: `validateOptions` read its fields
  // through own descriptors, but a TRANSPARENT Proxy around an otherwise
  // valid bag passes those reads. Now that the detector is safely obtained
  // from a data descriptor, gate the bag object itself (fail closed: the
  // refusal contract rejects a Proxy anywhere in `options`).
  const optionsGate = proxyGate(
    options,
    "decodeTestEvidenceBundle.options",
    isProxy,
  );
  if (optionsGate) return err(optionsGate);
  const nowFn = validatedOptions.value.now ?? Date.now;
  const clockResult = buildClock(nowFn);
  if (!clockResult.success) return clockResult;
  const clock: DecodeClock = clockResult.value;

  const preBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
  if (!preBudget.success) return preBudget;

  const root = readTestObjectContainer(raw, "bundle", isProxy);
  if (!root.success) return root;

  const sourceRaw = readRequiredField(
    root.value,
    "source",
    "bundle.source",
    isProxy,
  );
  if (!sourceRaw.success) return sourceRaw;
  const source = readBoundedString(sourceRaw.value, "bundle.source", isProxy);
  if (!source.success) return source;

  const recordsRaw = readRequiredField(
    root.value,
    "records",
    "bundle.records",
    isProxy,
  );
  if (!recordsRaw.success) return recordsRaw;
  const records = readDenseArray(
    recordsRaw.value,
    MAX_TEST_RECORDS,
    "bundle.records",
    isProxy,
  );
  if (!records.success) return records;

  const decodedRecords: TestEvidenceRecord[] = [];
  for (let i = 0; i < records.value.length; i++) {
    const recordPath = `bundle.records.${i}`;
    const record = readTestObjectContainer(
      records.value[i],
      recordPath,
      isProxy,
    );
    if (!record.success) return record;

    const fileRaw = readRequiredField(
      record.value,
      "file",
      `${recordPath}.file`,
      isProxy,
    );
    if (!fileRaw.success) return fileRaw;
    const file = readBoundedString(
      fileRaw.value,
      `${recordPath}.file`,
      isProxy,
    );
    if (!file.success) return file;

    const titleRaw = readRequiredField(
      record.value,
      "title",
      `${recordPath}.title`,
      isProxy,
    );
    if (!titleRaw.success) return titleRaw;
    const title = readBoundedString(
      titleRaw.value,
      `${recordPath}.title`,
      isProxy,
    );
    if (!title.success) return title;

    const assertionsRaw = readRequiredField(
      record.value,
      "assertions",
      `${recordPath}.assertions`,
      isProxy,
    );
    if (!assertionsRaw.success) return assertionsRaw;
    const assertions = readDenseArray(
      assertionsRaw.value,
      MAX_ASSERTIONS_PER_TEST,
      `${recordPath}.assertions`,
      isProxy,
    );
    if (!assertions.success) return assertions;

    const strippedAssertions: string[] = [];
    for (let a = 0; a < assertions.value.length; a++) {
      const assertionPath = `${recordPath}.assertions.${a}`;
      const text = readBoundedString(
        assertions.value[a],
        assertionPath,
        isProxy,
      );
      if (!text.success) return text;
      strippedAssertions.push(stripSampleLiterals(text.value));
    }

    decodedRecords.push({
      file: file.value,
      // Titles are evidence text too: redact literal-bearing titles BEFORE
      // they are stored, so a title such as `UserAccount returns "SECRET"`
      // can never carry the literal into proposals or serialized review JSON.
      title: stripSampleLiterals(title.value),
      assertions: strippedAssertions,
    });
  }

  const postBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
  if (!postBudget.success) return postBudget;

  return ok(markValidated({ source: source.value, records: decodedRecords }));
}

// ---------------------------------------------------------------------------
// proposeRulesFromTests
// ---------------------------------------------------------------------------

interface OntologyNameIndex {
  readonly entities: ReadonlyMap<string, true>;
  /** Property name -> owning entity names (bare `prop` and `Entity.prop`). */
  readonly properties: ReadonlyMap<string, readonly string[]>;
  readonly links: ReadonlyMap<string, true>;
  readonly actions: ReadonlyMap<string, true>;
}

function buildOntologyNameIndex(doc: OntologyDocument): OntologyNameIndex {
  const entities = new Map<string, true>();
  const properties = new Map<string, string[]>();
  const links = new Map<string, true>();
  const actions = new Map<string, true>();
  for (const entity of doc.entities) {
    entities.set(entity.name, true);
    for (const propName of Object.keys(entity.properties)) {
      const bare = properties.get(propName) ?? [];
      if (!bare.includes(entity.name)) bare.push(entity.name);
      properties.set(propName, bare);
      const composite = `${entity.name}.${propName}`;
      const compositeOwners = properties.get(composite) ?? [];
      if (!compositeOwners.includes(entity.name))
        compositeOwners.push(entity.name);
      properties.set(composite, compositeOwners);
    }
  }
  for (const link of doc.links) links.set(link.name, true);
  for (const action of doc.kinetic_actions) actions.set(action.name, true);
  return { entities, properties, links, actions };
}

/**
 * Identifier-like tokens of a text: bare identifiers or a single-dot
 * `Entity.property` composite; the regex is rebuilt per call (a shared `g`
 * regex would carry `lastIndex` state between calls).
 */
function tokenize(text: string): readonly string[] {
  return (
    text.match(/[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)?/g) ?? []
  );
}

function unwrapValidated<T>(wrapper: unknown, path: string): Result<T> {
  if (!isValidated(wrapper)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `the validated wrapper at ${path} is not registered`,
      ),
    );
  }
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(wrapper, "value");
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while unwrapping ${path}`,
      ),
    );
  }
  if (!desc || "get" in desc || "set" in desc) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `the validated wrapper at ${path} carries an accessor or missing value`,
      ),
    );
  }
  return ok(desc.value as T);
}

/**
 * Read ONE own data property of an ALREADY-VALIDATED payload during
 * re-validation. `markValidated` freezes only the wrapper, never the wrapped
 * value, so a caller can mutate `wrapper.value` between validation and use
 * (e.g. re-defining `title` as a throwing getter). Accessors are never
 * invoked, and reflection that throws is a HOSTILE_INPUT refusal, never an
 * escaping exception.
 */
function readSnapshotField(
  container: object,
  key: string,
  path: string,
): Result<unknown> {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(container, key);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `reflection threw while reading "${safeEcho(key)}" at ${path} (hostile mutation after validation)`,
      ),
    );
  }
  if (desc === undefined) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `field "${key}" is missing at ${path} (mutated after validation)`,
      ),
    );
  }
  if ("get" in desc || "set" in desc) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `field "${key}" at ${path} is an accessor (mutated after validation; getters are never invoked)`,
      ),
    );
  }
  return ok(desc.value);
}

/** Read ONE own data property that must still be a plain string. */
function readSnapshotString(
  container: object,
  key: string,
  path: string,
): Result<string> {
  const raw = readSnapshotField(container, key, path);
  if (!raw.success) return raw;
  if (typeof raw.value !== "string") {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        path,
        `field "${key}" at ${path} is no longer a string after validation`,
      ),
    );
  }
  return ok(raw.value);
}

/** A plain-string snapshot of one validated test record. */
interface SnapshotRecord {
  readonly file: string;
  readonly title: string;
  readonly assertions: readonly string[];
}

interface BundleSnapshot {
  readonly source: string;
  readonly records: readonly SnapshotRecord[];
}

/**
 * Copy the MUTABLE contents of a `Validated<TestEvidenceBundle>` into a plain
 * snapshot BEFORE traversal: the wrapper freeze does not cover `value`, so
 * every field is re-read through its own data-property descriptor and any
 * invalidated content (accessor, missing field, wrong type, hostile Proxy
 * trap) is refused with HOSTILE_INPUT instead of being trusted.
 */
function snapshotBundle(bundle: TestEvidenceBundle): Result<BundleSnapshot> {
  const source = readSnapshotString(bundle, "source", "bundle.source");
  if (!source.success) return source;
  if (source.value.length > MAX_TEST_STRING_LENGTH) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "bundle.source",
        "the field exceeds the decode bound after validation",
      ),
    );
  }

  const recordsRaw = readSnapshotField(bundle, "records", "bundle.records");
  if (!recordsRaw.success) return recordsRaw;
  if (!Array.isArray(recordsRaw.value)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "bundle.records",
        "the bundle records are no longer a dense array after validation",
      ),
    );
  }
  const rawRecords = recordsRaw.value;
  if (rawRecords.length > MAX_TEST_RECORDS) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "bundle.records",
        "the bundle records exceed the decode bound after validation",
      ),
    );
  }
  const records: SnapshotRecord[] = [];
  for (let i = 0; i < rawRecords.length; i++) {
    const recordPath = `bundle.records.${i}`;
    const recordRaw = readSnapshotField(rawRecords, String(i), recordPath);
    if (!recordRaw.success) return recordRaw;
    const record = recordRaw.value;
    if (
      record === null ||
      typeof record !== "object" ||
      Array.isArray(record)
    ) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          recordPath,
          `the record at ${recordPath} is no longer a plain object after validation`,
        ),
      );
    }
    const container = record;
    const file = readSnapshotString(container, "file", `${recordPath}.file`);
    if (!file.success) return file;
    const title = readSnapshotString(container, "title", `${recordPath}.title`);
    if (!title.success) return title;
    if (
      file.value.length > MAX_TEST_STRING_LENGTH ||
      title.value.length > MAX_TEST_STRING_LENGTH
    ) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          recordPath,
          "the field exceeds the decode bound after validation",
        ),
      );
    }
    const strippedTitle = stripSampleLiterals(title.value);

    const assertionsRaw = readSnapshotField(
      container,
      "assertions",
      `${recordPath}.assertions`,
    );
    if (!assertionsRaw.success) return assertionsRaw;
    if (!Array.isArray(assertionsRaw.value)) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          `${recordPath}.assertions`,
          "the assertions are no longer a dense array after validation",
        ),
      );
    }
    const rawAssertions = assertionsRaw.value;
    if (rawAssertions.length > MAX_ASSERTIONS_PER_TEST) {
      return err(
        new OntologyCodecError(
          "HOSTILE_INPUT",
          `${recordPath}.assertions`,
          "the assertions exceed the decode bound after validation",
        ),
      );
    }
    const assertions: string[] = [];
    for (let a = 0; a < rawAssertions.length; a++) {
      const text = readSnapshotString(
        rawAssertions,
        String(a),
        `${recordPath}.assertions.${a}`,
      );
      if (!text.success) return text;
      if (text.value.length > MAX_TEST_STRING_LENGTH) {
        return err(
          new OntologyCodecError(
            "HOSTILE_INPUT",
            `${recordPath}.assertions.${a}`,
            "the field exceeds the decode bound after validation",
          ),
        );
      }
      assertions.push(stripSampleLiterals(text.value));
    }
    records.push({ file: file.value, title: strippedTitle, assertions });
  }
  return ok({ source: source.value, records });
}

interface ProposalAccumulator {
  readonly byKey: Map<string, TestRuleProposal>;
}

function evidenceKey(evidence: TestRuleEvidence): string {
  // Tuple encoding, NOT a NUL join: `readBoundedString` accepts NUL
  // characters, so `("a\0b", "c")` and `("a", "b\0c")` collide under a NUL
  // join and one evidence entry would be wrongly deduplicated.
  return JSON.stringify([evidence.file, evidence.title]);
}

/**
 * Merge one observation into the accumulator: deduplicated evidence sorted by
 * `(file, title)` and capped at `MAX_EVIDENCE_PER_PROPOSAL`, proposals capped
 * at `MAX_RULE_PROPOSALS`.
 */
function accumulateProposal(
  accumulator: ProposalAccumulator,
  proposal: TestRuleProposal,
): Result<null> {
  const key = [
    proposal.target_kind,
    proposal.target_name,
    proposal.entity_name ?? "",
  ].join("\u0000");
  const existing = accumulator.byKey.get(key);
  if (existing !== undefined) {
    const merged = [...existing.evidence];
    for (const entry of proposal.evidence) {
      const marker = evidenceKey(entry);
      if (merged.some((e) => evidenceKey(e) === marker)) continue;
      merged.push(entry);
    }
    merged.sort(
      (a, b) =>
        compareCodePoint(a.file, b.file) || compareCodePoint(a.title, b.title),
    );
    accumulator.byKey.set(key, {
      ...existing,
      evidence: merged.slice(0, MAX_EVIDENCE_PER_PROPOSAL),
    });
    return ok(null);
  }
  if (accumulator.byKey.size >= MAX_RULE_PROPOSALS) {
    return err(
      new OntologyCodecError(
        "BOUNDS_EXCEEDED",
        "proposals",
        `proposal count exceeds MAX_RULE_PROPOSALS (${MAX_RULE_PROPOSALS}) at ${safeEcho(proposal.target_name)}`,
      ),
    );
  }
  accumulator.byKey.set(key, proposal);
  return ok(null);
}

/**
 * Deterministically propose candidate rules from a validated test bundle:
 * test `title` and stripped `assertions` texts are tokenized into
 * identifier-like tokens and matched by EXACT name against the ontology's
 * entities, properties, links, and kinetic actions. Duplicate targets are
 * merged with deduplicated evidence citing only `file` and `title`; the run
 * is capped at `MAX_RULE_PROPOSALS` and sorted deterministically, so the
 * output is byte-stable regardless of input ordering. A Proxy `isProxy`
 * detector is REQUIRED and gates the options bag; the mutable validated
 * payloads are re-read through own data-property descriptors into a plain
 * snapshot before traversal. The result is review
 * data only — `.architecture/ontology.yaml` is never mutated.
 */
export function proposeRulesFromTests(
  ontology: Validated<OntologyDocument>,
  bundle: Validated<TestEvidenceBundle>,
  options: ProposeRulesFromTestsOptions,
): Result<readonly TestRuleProposal[]> {
  const ontologyResult = unwrapValidated<OntologyDocument>(
    ontology,
    "ontology",
  );
  if (!ontologyResult.success) return ontologyResult;
  const bundleResult = unwrapValidated<TestEvidenceBundle>(bundle, "bundle");
  if (!bundleResult.success) return bundleResult;

  // Options are read through own data-property descriptors only (accessors
  // and polluting keys are refused); the injected ports are untrusted.
  const validatedOptions = validateOptions(
    options,
    "proposeRulesFromTests.options",
    true,
  );
  if (!validatedOptions.success) return validatedOptions;
  const isProxy = validatedOptions.value.isProxy;
  // The options bag itself is untrusted: `validateOptions` read its fields
  // through own descriptors, but a TRANSPARENT Proxy around an otherwise
  // valid bag passes those reads. Now that the detector is safely obtained
  // from a data descriptor, gate the bag object itself BEFORE any further
  // reflection (fail closed: a Proxy anywhere in `options` is refused).
  const optionsGate = proxyGate(
    options,
    "proposeRulesFromTests.options",
    isProxy,
  );
  if (optionsGate) return err(optionsGate);
  const nowFn = validatedOptions.value.now ?? Date.now;
  let startMs: number;
  try {
    startMs = nowFn();
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "now",
        "the injected clock threw while reading the start time",
      ),
    );
  }
  if (!Number.isFinite(startMs)) {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "now",
        "the injected clock returned a non-finite start time",
      ),
    );
  }
  const clock: DecodeClock = { now: nowFn, startMs };
  const budget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
  if (!budget.success) return budget;

  const doc = ontologyResult.value;
  const testBundle = bundleResult.value;
  // The validated payloads are MUTABLE after validation (`markValidated`
  // freezes only the wrapper, never `value`): re-read their own data
  // properties into a plain snapshot BEFORE traversal, refusing any
  // invalidated content with HOSTILE_INPUT instead of trusting it.
  const snapshot = snapshotBundle(testBundle);
  if (!snapshot.success) return snapshot;
  let index: OntologyNameIndex;
  try {
    index = buildOntologyNameIndex(doc);
  } catch {
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        "the ontology document mutated after validation (hostile accessor or Proxy trap)",
      ),
    );
  }

  const accumulator: ProposalAccumulator = { byKey: new Map() };
  for (const record of snapshot.value.records) {
    // Exact-name matching over the title and the (already stripped)
    // assertion texts. Evidence cites only `file` and `title`.
    const texts: readonly string[] = [record.title, ...record.assertions];
    const seenTargets = new Set<string>();
    for (const text of texts) {
      for (const token of tokenize(text)) {
        for (const match of matchToken(token, index)) {
          const marker = [
            match.target_kind,
            match.target_name,
            match.entity_name ?? "",
          ].join("\u0000");
          if (seenTargets.has(marker)) continue;
          seenTargets.add(marker);
          const accumulated = accumulateProposal(accumulator, {
            target_kind: match.target_kind,
            target_name: match.target_name,
            ...(match.entity_name === undefined
              ? {}
              : { entity_name: match.entity_name }),
            evidence: [{ file: record.file, title: record.title }],
            status: "pending",
            provenance: { source: snapshot.value.source, path: "records" },
          });
          if (!accumulated.success) return accumulated;
        }
      }
    }
  }

  const proposals = [...accumulator.byKey.values()].sort(
    (a, b) =>
      compareCodePoint(a.target_kind, b.target_kind) ||
      compareCodePoint(a.target_name, b.target_name) ||
      compareCodePoint(a.entity_name ?? "", b.entity_name ?? "") ||
      // Final canonical tie-breaker: identical sort keys are ordered by
      // their full serialised form so output is order-independent.
      compareCodePoint(JSON.stringify(a), JSON.stringify(b)),
  );
  const finalBudget = checkBudget(clock, MAX_PARSE_BUDGET_MS, "timeout");
  if (!finalBudget.success) return finalBudget;
  return ok(proposals);
}

interface TokenMatch {
  readonly target_kind: TestRuleTargetKind;
  readonly target_name: string;
  readonly entity_name?: string;
}

/** Exact-name matches of one token against the ontology name index. */
function matchToken(
  token: string,
  index: OntologyNameIndex,
): readonly TokenMatch[] {
  const matches: TokenMatch[] = [];
  if (index.entities.has(token)) {
    matches.push({ target_kind: "entity", target_name: token });
  }
  const propertyOwners = index.properties.get(token);
  if (propertyOwners !== undefined) {
    // A `Entity.prop` composite token proposes the bare property name with
    // the owning entity attached; a bare token proposes the property itself.
    const propName = token.includes(".")
      ? token.slice(token.indexOf(".") + 1)
      : token;
    for (const owner of propertyOwners) {
      matches.push({
        target_kind: "property",
        target_name: propName,
        entity_name: owner,
      });
    }
  }
  if (index.links.has(token)) {
    matches.push({ target_kind: "link", target_name: token });
  }
  if (index.actions.has(token)) {
    matches.push({ target_kind: "action", target_name: token });
  }
  return matches;
}

// ---------------------------------------------------------------------------
// serializeTestRuleProposalReview
// ---------------------------------------------------------------------------

export interface SerializeTestRuleProposalOptions {
  /** Injected Proxy detector (e.g. `util.types.isProxy`); REQUIRED. */
  readonly isProxy?: IsProxyDetector;
}

const TEST_RULE_TARGET_KINDS: ReadonlySet<string> = new Set([
  "entity",
  "property",
  "link",
  "action",
]);

const TEST_RULE_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "accepted",
  "rejected",
]);

/**
 * Serialise rule proposals into the deterministic, code-point-sorted review
 * JSON at `.architecture/ontology.discovery-review.json`. The proposals
 * argument is UNTRUSTED: the array and every nested object are validated with
 * bounded, descriptor-only reads (Proxy gates, accessor refusals, dense-array
 * checks, bounds and field-type enforcement) before anything is projected, so
 * neither a hostile Proxy trap nor a throwing accessor can escape the
 * `Result` contract, and only allow-listed field values can reach the output.
 * The output never contains sample values or assertion literals and never
 * mutates `.architecture/ontology.yaml`.
 */
export function serializeTestRuleProposalReview(
  proposals: readonly TestRuleProposal[],
  options: SerializeTestRuleProposalOptions,
): Result<string> {
  const validatedOptions = validateOptions(
    options,
    "serializeTestRuleProposalReview.options",
    true,
  );
  if (!validatedOptions.success) return validatedOptions;
  const isProxy = validatedOptions.value.isProxy;
  const optionsGate = proxyGate(
    options,
    "serializeTestRuleProposalReview.options",
    isProxy,
  );
  if (optionsGate) return err(optionsGate);

  const items = readDenseArray(
    proposals,
    MAX_RULE_PROPOSALS,
    "proposals",
    isProxy,
  );
  if (!items.success) return items;

  const validated: TestRuleProposal[] = [];
  for (let i = 0; i < items.value.length; i++) {
    const proposalPath = `proposals.${i}`;
    const container = readTestObjectContainer(
      items.value[i],
      proposalPath,
      isProxy,
    );
    if (!container.success) return container;
    const read = readValidatedProposal(container.value, proposalPath, isProxy);
    if (!read.success) return read;
    validated.push(read.value);
  }

  // Canonical order independent of the input ordering (final full-form
  // tie-breaker, mirroring `proposeRulesFromTests`).
  validated.sort(
    (a, b) =>
      compareCodePoint(a.target_kind, b.target_kind) ||
      compareCodePoint(a.target_name, b.target_name) ||
      compareCodePoint(a.entity_name ?? "", b.entity_name ?? "") ||
      compareCodePoint(JSON.stringify(a), JSON.stringify(b)),
  );

  const document: TestRuleProposalReviewDocument = {
    schema_version: "1.0",
    target: LINK_PROPOSAL_REVIEW_TARGET,
    data_only_notice: DISCOVERY_DATA_ONLY_NOTICE,
    proposals: validated,
  };
  return ok(serializeBriefJson(document));
}

/** Read one bounded, non-empty string field through its own descriptor. */
function readSerialisedString(
  container: object,
  key: string,
  path: string,
  isProxy: IsProxyDetector | undefined,
): Result<string> {
  const raw = readOwnDataProperty(container, key, path, isProxy);
  if (!raw.success) return raw;
  if (raw.value === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        path,
        `missing required field "${key}" at ${path}`,
      ),
    );
  }
  return readBoundedString(raw.value, path, isProxy);
}

/** Read one proposal object with bounded, descriptor-only field reads. */
function readValidatedProposal(
  container: object,
  proposalPath: string,
  isProxy: IsProxyDetector | undefined,
): Result<TestRuleProposal> {
  const kindRaw = readSerialisedString(
    container,
    "target_kind",
    `${proposalPath}.target_kind`,
    isProxy,
  );
  if (!kindRaw.success) return kindRaw;
  if (!TEST_RULE_TARGET_KINDS.has(kindRaw.value)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${proposalPath}.target_kind`,
        `unsupported target_kind at ${proposalPath}.target_kind`,
      ),
    );
  }

  const name = readSerialisedString(
    container,
    "target_name",
    `${proposalPath}.target_name`,
    isProxy,
  );
  if (!name.success) return name;

  // Optional field: present means a bounded string, absent means omitted.
  let entityName: string | undefined;
  const entityRaw = readOwnDataProperty(
    container,
    "entity_name",
    `${proposalPath}.entity_name`,
    isProxy,
  );
  if (!entityRaw.success) return entityRaw;
  if (entityRaw.value !== undefined) {
    const entity = readBoundedString(
      entityRaw.value,
      `${proposalPath}.entity_name`,
      isProxy,
    );
    if (!entity.success) return entity;
    entityName = entity.value;
  }

  const evidenceRaw = readOwnDataProperty(
    container,
    "evidence",
    `${proposalPath}.evidence`,
    isProxy,
  );
  if (!evidenceRaw.success) return evidenceRaw;
  if (evidenceRaw.value === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${proposalPath}.evidence`,
        `missing required field "evidence" at ${proposalPath}.evidence`,
      ),
    );
  }
  const evidenceArray = readDenseArray(
    evidenceRaw.value,
    MAX_EVIDENCE_PER_PROPOSAL,
    `${proposalPath}.evidence`,
    isProxy,
  );
  if (!evidenceArray.success) return evidenceArray;
  const evidence: TestRuleEvidence[] = [];
  for (let e = 0; e < evidenceArray.value.length; e++) {
    const entryPath = `${proposalPath}.evidence.${e}`;
    const entry = readTestObjectContainer(
      evidenceArray.value[e],
      entryPath,
      isProxy,
    );
    if (!entry.success) return entry;
    const file = readSerialisedString(
      entry.value,
      "file",
      `${entryPath}.file`,
      isProxy,
    );
    if (!file.success) return file;
    const title = readSerialisedString(
      entry.value,
      "title",
      `${entryPath}.title`,
      isProxy,
    );
    if (!title.success) return title;
    evidence.push({
      file: file.value,
      title: stripSampleLiterals(title.value),
    });
  }
  evidence.sort(
    (a, b) =>
      compareCodePoint(a.file, b.file) || compareCodePoint(a.title, b.title),
  );

  const statusRaw = readSerialisedString(
    container,
    "status",
    `${proposalPath}.status`,
    isProxy,
  );
  if (!statusRaw.success) return statusRaw;
  if (!TEST_RULE_STATUSES.has(statusRaw.value)) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${proposalPath}.status`,
        `unsupported status at ${proposalPath}.status`,
      ),
    );
  }

  const provenanceRaw = readOwnDataProperty(
    container,
    "provenance",
    `${proposalPath}.provenance`,
    isProxy,
  );
  if (!provenanceRaw.success) return provenanceRaw;
  if (provenanceRaw.value === undefined) {
    return err(
      new OntologyCodecError(
        "MALFORMED_ONTOLOGY",
        `${proposalPath}.provenance`,
        `missing required field "provenance" at ${proposalPath}.provenance`,
      ),
    );
  }
  const provenance = readTestObjectContainer(
    provenanceRaw.value,
    `${proposalPath}.provenance`,
    isProxy,
  );
  if (!provenance.success) return provenance;
  const source = readSerialisedString(
    provenance.value,
    "source",
    `${proposalPath}.provenance.source`,
    isProxy,
  );
  if (!source.success) return source;
  const path = readSerialisedString(
    provenance.value,
    "path",
    `${proposalPath}.provenance.path`,
    isProxy,
  );
  if (!path.success) return path;

  return ok({
    target_kind: kindRaw.value as TestRuleTargetKind,
    target_name: name.value,
    ...(entityName === undefined ? {} : { entity_name: entityName }),
    evidence,
    status: statusRaw.value as TestRuleProposal["status"],
    provenance: { source: source.value, path: path.value },
  });
}
