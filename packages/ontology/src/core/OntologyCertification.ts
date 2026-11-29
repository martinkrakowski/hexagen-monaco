// packages/ontology/src/core/OntologyCertification.ts
//
// Pure certification-status demotion over validated ontology documents.
//
// TRUST MODEL: `demoteChangedCertifiedElements` and `normalizeOntologyAst`
// take no Proxy detector, so transparent Proxies are not detected here; the
// guarantee is only that throwing traps, accessors and malformed shapes are
// refused (HOSTILE_INPUT / MALFORMED_ONTOLOGY / BOUNDS_EXCEEDED as a Result —
// the function NEVER throws). Zero `node:*`, filesystem, or network imports:
// this module is pure domain logic over the already-validated AST.
//
// Comparison is structured and field-by-field (no text parsing, no
// `JSON.stringify` of whole objects): any element certified in BOTH the
// previous and the next ontology whose contract-relevant fields changed is
// demoted to `"draft"` in the returned copy.

import {
  OntologyCodecError,
  err,
  markValidated,
  ok,
  type OntologyCertificationStatus,
  type OntologyDocument,
  type OntologyEntity,
  type OntologyInvariant,
  type OntologyKineticAction,
  type OntologyLink,
  type OntologyStructuredProvenance,
  type OntologyProperty,
  type Result,
  type Validated,
} from "./OntologyAst.js";
import { normalizeOntologyAst } from "./OntologyCodec.js";

/** Absent certification status means `"draft"`. */
export function effectiveCertificationStatus(
  status?: OntologyCertificationStatus,
): OntologyCertificationStatus {
  return status ?? "draft";
}

/** Field-by-field comparison of two property schemas, ignoring their own
 * certification status (the demotion decision must not depend on it). */
function propertySchemasDiffer(
  prev: OntologyProperty | undefined,
  next: OntologyProperty | undefined,
): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.type !== next.type) return true;
  if (prev.description !== next.description) return true;
  const prevEnum = prev.enum_values;
  const nextEnum = next.enum_values;
  if (prevEnum === undefined || nextEnum === undefined) {
    if (prevEnum !== nextEnum) return true;
  } else if (prevEnum.length !== nextEnum.length) {
    return true;
  } else {
    for (let i = 0; i < prevEnum.length; i++) {
      if (prevEnum[i] !== nextEnum[i]) return true;
    }
  }
  return false;
}

/** Do the two property RECORDS differ, ignoring per-property certification
 * status? Matched by key; an added or removed key is a difference. */
function propertyRecordsDiffer(
  prev: Readonly<Record<string, OntologyProperty>>,
  next: Readonly<Record<string, OntologyProperty>>,
): boolean {
  const prevKeys = Object.keys(prev);
  const nextKeys = Object.keys(next);
  if (prevKeys.length !== nextKeys.length) return true;
  for (const key of nextKeys) {
    if (!(key in prev)) return true;
    if (propertySchemasDiffer(prev[key], next[key])) {
      return true;
    }
  }
  return false;
}

function arraysDiffer<T>(
  prev: readonly T[] | undefined,
  next: readonly T[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return prev !== next;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (prev[i] !== next[i]) return true;
  }
  return false;
}

/** Deterministic structural comparison of two `structured_provenance`
 * lists. The normaliser sorts the entries by
 * (connector, table, document_set, key_column), so index-wise comparison of
 * the normalised lists is order-independent. */
function structuredProvenanceDiffers(
  prev: readonly OntologyStructuredProvenance[] | undefined,
  next: readonly OntologyStructuredProvenance[] | undefined,
): boolean {
  if (prev === undefined || next === undefined) return prev !== next;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.connector !== b.connector ||
      a.key_column !== b.key_column ||
      a.table !== b.table ||
      a.document_set !== b.document_set
    ) {
      return true;
    }
  }
  return false;
}

function invariantsDiffer(
  prev: readonly OntologyInvariant[],
  next: readonly OntologyInvariant[],
): boolean {
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a.scope !== b.scope ||
      a.field !== b.field ||
      a.op !== b.op ||
      !invariantValuesEqual(a.value, b.value)
    ) {
      return true;
    }
  }
  return false;
}

function invariantValuesEqual(
  a: OntologyInvariant["value"],
  b: OntologyInvariant["value"],
): boolean {
  // Only arrays are walked as arrays: comparing two non-array objects with
  // `arraysDiffer` used to read `.length` off them (and a forged `null`
  // value crashed the demotion). Non-array values — including `null` —
  // compare by identity, so `null === null` is equal.
  if (Array.isArray(a) && Array.isArray(b)) return !arraysDiffer(a, b);
  if (Array.isArray(a) || Array.isArray(b)) return true;
  return a === b;
}

/**
 * Return a NEW ontology in which every element certified in BOTH `previous`
 * and `next` whose contract-relevant fields changed is demoted to `draft`.
 * Never throws: normalization AND the whole change comparison run inside one
 * `try/catch`, so any failure is returned as a typed `err(OntologyCodecError)`
 * (`HOSTILE_INPUT` when the thrown cause is not already an
 * `OntologyCodecError`).
 */
export function demoteChangedCertifiedElements(
  previous: Validated<OntologyDocument>,
  next: Validated<OntologyDocument>,
): Result<Validated<OntologyDocument>> {
  try {
    const prevDoc = normalizeOntologyAst(previous);
    const nextDoc = normalizeOntologyAst(next);
    return demoteWithinNormalised(prevDoc, nextDoc);
  } catch (cause: unknown) {
    if (cause instanceof OntologyCodecError) return err(cause);
    return err(
      new OntologyCodecError(
        "HOSTILE_INPUT",
        "ontology",
        "demotion refused non-plain or hostile ontology input",
      ),
    );
  }
}

/** Pure comparison over two already-normalised documents. Only ever called
 * inside `demoteChangedCertifiedElements`'s `try/catch`, so an unexpected
 * throw during the comparison still surfaces as a typed refusal, never as
 * an exception escaping the demotion entry point. */
function demoteWithinNormalised(
  prevDoc: Validated<OntologyDocument>,
  nextDoc: Validated<OntologyDocument>,
): Result<Validated<OntologyDocument>> {
  const prevByName = <T extends { name: string }>(items: readonly T[]) => {
    const map = new Map<string, T>();
    for (const item of items) map.set(item.name, item);
    return map;
  };

  /** Demote per-property certified schemas whose contract fields changed,
   * matched by key across the previous / next property records. */
  const demoteProperties = (
    prevProps: Readonly<Record<string, OntologyProperty>>,
    nextProps: Readonly<Record<string, OntologyProperty>>,
  ): { props: Record<string, OntologyProperty>; demoted: boolean } => {
    let demoted = false;
    const props: Record<string, OntologyProperty> = {};
    for (const key of Object.keys(nextProps)) {
      const nextProp = nextProps[key];
      const prevProp = prevProps[key];
      if (
        nextProp.certification_status === "certified" &&
        prevProp?.certification_status === "certified" &&
        propertySchemasDiffer(prevProp, nextProp)
      ) {
        demoted = true;
        props[key] = { ...nextProp, certification_status: "draft" as const };
      } else {
        props[key] = nextProp;
      }
    }
    return { props, demoted };
  };

  const prevEntities = prevDoc.value.entities;
  const prevLinks = prevDoc.value.links;
  const prevActions = prevDoc.value.kinetic_actions;
  const prevEntityByName = prevByName(prevEntities);
  const prevLinkByName = prevByName(prevLinks);
  const prevActionByName = prevByName(prevActions);

  let changed = false;

  const entities: OntologyEntity[] = nextDoc.value.entities.map((entity) => {
    const prevEntity = prevEntityByName.get(entity.name);
    const { props, demoted: propsDemoted } = demoteProperties(
      prevEntity?.properties ?? {},
      entity.properties,
    );
    const nextEntity: OntologyEntity = propsDemoted
      ? { ...entity, properties: props }
      : entity;
    if (
      nextEntity.certification_status === "certified" &&
      prevEntity?.certification_status === "certified"
    ) {
      const schemaChanged =
        nextEntity.sensitivity_group !== prevEntity.sensitivity_group ||
        arraysDiffer(nextEntity.identity_keys, prevEntity.identity_keys) ||
        arraysDiffer(nextEntity.provenance, prevEntity.provenance) ||
        structuredProvenanceDiffers(
          prevEntity.structured_provenance,
          nextEntity.structured_provenance,
        ) ||
        nextEntity.bounded_context !== prevEntity.bounded_context ||
        propertyRecordsDiffer(prevEntity.properties, nextEntity.properties);
      if (schemaChanged) {
        changed = true;
        return { ...nextEntity, certification_status: "draft" as const };
      }
    }
    if (propsDemoted) changed = true;
    return nextEntity;
  });

  const links: OntologyLink[] = nextDoc.value.links.map((link) => {
    const prevLink = prevLinkByName.get(link.name);
    if (
      link.certification_status === "certified" &&
      prevLink?.certification_status === "certified"
    ) {
      const schemaChanged =
        link.from !== prevLink.from ||
        link.to !== prevLink.to ||
        link.cardinality !== prevLink.cardinality ||
        link.join.from_field !== prevLink.join.from_field ||
        link.join.to_field !== prevLink.join.to_field;
      if (schemaChanged) {
        changed = true;
        return { ...link, certification_status: "draft" as const };
      }
    }
    return link;
  });

  const kineticActions: OntologyKineticAction[] =
    nextDoc.value.kinetic_actions.map((action) => {
      const prevAction = prevActionByName.get(action.name);
      const { props, demoted: propsDemoted } = demoteProperties(
        prevAction?.payload ?? {},
        action.payload,
      );
      const nextAction: OntologyKineticAction = propsDemoted
        ? { ...action, payload: props }
        : action;
      if (
        nextAction.certification_status === "certified" &&
        prevAction?.certification_status === "certified"
      ) {
        const schemaChanged =
          nextAction.bounded_context !== prevAction.bounded_context ||
          nextAction.target !== prevAction.target ||
          arraysDiffer(nextAction.allowed_roles, prevAction.allowed_roles) ||
          propertyRecordsDiffer(prevAction.payload, nextAction.payload) ||
          invariantsDiffer(prevAction.invariants, nextAction.invariants);
        if (schemaChanged) {
          changed = true;
          return { ...nextAction, certification_status: "draft" as const };
        }
      }
      if (propsDemoted) changed = true;
      return nextAction;
    });

  if (!changed) return ok(nextDoc);

  return ok(
    markValidated({
      ...nextDoc.value,
      entities,
      links,
      kinetic_actions: kineticActions,
    }),
  );
}
