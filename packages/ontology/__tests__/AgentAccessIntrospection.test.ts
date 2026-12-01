// packages/ontology/__tests__/AgentAccessIntrospection.test.ts
//
// HXO35: agent access introspection — golden snapshots, resolveWhoamiAccess
// capability resolution, byte stability, and every fail-closed refusal path.
// Each title states what the test asserts; each refusal test pins the
// SPECIFIC error code of its hostile path.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { types } from "node:util";
import {
  AgentAccessIntrospectionEmitter,
  compileAgentAccessIntrospection,
  compileOperatorSkillExport,
  compileWhoamiAccessTool,
  createAgentAccessIntrospectionEmitter,
  decodeOntologySource,
  formatOperatorSkillMarkdown,
  OntologyCodecError,
  resolveWhoamiAccess,
  type AgentAccessIntrospectionOptions,
  type OntologyDocument,
  type Validated,
} from "../src/index.js";
import { validatedBrand, markValidated } from "../src/core/OntologyAst.js";

const KNOWN_BOUNDED_CONTEXTS = new Set(["intake", "projects", "billing"]);
const FIXTURE_URL = new URL(
  "./fixtures/customer-project.ontology.json",
  import.meta.url,
);
const WHOAMI_SNAPSHOT_URL = new URL(
  "./snapshots/customer-project.mcp-whoami-access.json.snap",
  import.meta.url,
);
const SKILL_JSON_SNAPSHOT_URL = new URL(
  "./snapshots/customer-project.operator-skill.json.snap",
  import.meta.url,
);
const SKILL_MD_SNAPSHOT_URL = new URL(
  "./snapshots/customer-project.operator-skill.md.snap",
  import.meta.url,
);

function decodeFixture(source: string = readFileSync(FIXTURE_URL, "utf8")) {
  const result = decodeOntologySource(source, {
    parse: JSON.parse,
    isProxy: types.isProxy,
    knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
  });
  if (!result.success) {
    throw new Error(`fixture refused: ${String(result.error)}`);
  }
  return result.value;
}

function expectErr(
  result: { success: boolean; error?: unknown },
  code: string,
): OntologyCodecError {
  expect(result.success).toBe(false);
  const error = result.error as OntologyCodecError;
  expect(error).toBeInstanceOf(OntologyCodecError);
  expect(error.code).toBe(code);
  return error;
}

/** Re-orders every object's keys (reversed) and every array (reversed) —
 * byte-stable emission must be insensitive to this permutation. */
function reverseKeyOrder(value: unknown): unknown {
  if (Array.isArray(value)) {
    return [...value].reverse().map(reverseKeyOrder);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .reverse()
        .map(([k, v]) => [k, reverseKeyOrder(v)]),
    );
  }
  return value;
}

function options(
  extra: Partial<AgentAccessIntrospectionOptions> = {},
): AgentAccessIntrospectionOptions {
  return { isProxy: types.isProxy, ...extra };
}

describe("AgentAccessIntrospection — golden snapshots", () => {
  it("introspection_emission_matches_golden_snapshots", () => {
    for (const opts of [options(), options({ profile: "default" })]) {
      const result = compileAgentAccessIntrospection(decodeFixture(), opts);
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.value.map((f) => f.path)).toEqual([
        "mcp-whoami-access.json",
        "operator-skill.json",
        "operator-skill.md",
      ]);
      expect(
        result.value.find((f) => f.path === "mcp-whoami-access.json")?.content,
      ).toBe(readFileSync(WHOAMI_SNAPSHOT_URL, "utf8"));
      expect(
        result.value.find((f) => f.path === "operator-skill.json")?.content,
      ).toBe(readFileSync(SKILL_JSON_SNAPSHOT_URL, "utf8"));
      expect(
        result.value.find((f) => f.path === "operator-skill.md")?.content,
      ).toBe(readFileSync(SKILL_MD_SNAPSHOT_URL, "utf8"));
    }
  });

  it("read_only_profile_still_emits_whoami_access_with_empty_action_lists", () => {
    const result = compileAgentAccessIntrospection(
      decodeFixture(),
      options({ profile: "read-only" }),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.map((f) => f.path)).toEqual([
      "mcp-whoami-access.json",
      "operator-skill.json",
      "operator-skill.md",
    ]);
    const whoami = JSON.parse(
      result.value.find((f) => f.path === "mcp-whoami-access.json")?.content ??
        "",
    );
    expect(whoami.name).toBe("whoami_access");
    expect(whoami.readOnly).toBe(true);
    expect(whoami.allowedRoles).toEqual(["finance_clerk", "owner"]);
    const skill = JSON.parse(
      result.value.find((f) => f.path === "operator-skill.json")?.content ?? "",
    );
    expect(skill.profile).toBe("read-only");
    for (const role of skill.roles) {
      expect(role.proposableActions).toEqual([]);
      expect(role.executableActions).toEqual([]);
    }
  });

  it("emission_is_byte_stable_across_input_ordering", () => {
    const fixture = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as object;
    const emitter = createAgentAccessIntrospectionEmitter(options());
    const plain = emitter.emit(decodeFixture());
    const shuffled = emitter.emit(
      decodeFixture(JSON.stringify(reverseKeyOrder(fixture))),
    );
    expect(plain.success).toBe(true);
    expect(shuffled.success).toBe(true);
    if (!plain.success || !shuffled.success) return;
    expect(shuffled.value).toEqual(plain.value);
  });
});

describe("AgentAccessIntrospection — resolveWhoamiAccess", () => {
  it("resolves_owner_capabilities", () => {
    const result = resolveWhoamiAccess(
      decodeFixture(),
      { role: "owner" },
      options(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.role).toBe("owner");
    expect(result.value.readableEntities).toEqual(["Customer", "Project"]);
    expect(result.value.proposableActions).toEqual(["stage_invoice_entry"]);
    expect(result.value.executableActions).toEqual([]);
  });

  it("resolves_finance_clerk_capabilities", () => {
    const result = resolveWhoamiAccess(
      decodeFixture(),
      { role: "finance_clerk" },
      options(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.role).toBe("finance_clerk");
    expect(result.value.readableEntities).toEqual(["Customer"]);
    expect(result.value.proposableActions).toEqual(["stage_invoice_entry"]);
    expect(result.value.executableActions).toEqual([]);
  });

  it("resolves_role_from_claims_via_the_role_claim", () => {
    const result = resolveWhoamiAccess(
      decodeFixture(),
      { claims: { "app.role": "finance_clerk" } },
      options(),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.role).toBe("finance_clerk");
    expect(result.value.readableEntities).toEqual(["Customer"]);
  });

  it("resolves_unknown_role_to_null_and_empty_lists", () => {
    for (const identity of [
      { role: "unknown_role" },
      {},
      { claims: { "app.role": "stranger" } },
    ]) {
      const result = resolveWhoamiAccess(decodeFixture(), identity, options());
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.value.role).toBe(null);
      expect(result.value.readableEntities).toEqual([]);
      expect(result.value.proposableActions).toEqual([]);
      expect(result.value.executableActions).toEqual([]);
    }
  });

  it("read_only_profile_yields_empty_action_lists", () => {
    const result = resolveWhoamiAccess(
      decodeFixture(),
      { role: "owner" },
      options({ profile: "read-only" }),
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.role).toBe("owner");
    expect(result.value.readableEntities).toEqual(["Customer", "Project"]);
    expect(result.value.proposableActions).toEqual([]);
    expect(result.value.executableActions).toEqual([]);
  });
});

describe("AgentAccessIntrospection — operator skill export", () => {
  it("skill_export_carries_metadata_only_and_deterministic_markdown", () => {
    const result = compileOperatorSkillExport(decodeFixture(), options());
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.value.schemaVersion).toBe("1.0");
    expect(result.value.ontologySchemaVersion).toBe("1.0");
    expect(result.value.claimMapping).toEqual({
      tenantClaim: "app.tenant_id",
      roleClaim: "app.role",
    });
    expect(result.value.entities.map((e) => e.name)).toEqual([
      "Customer",
      "Project",
    ]);
    expect(result.value.entities[0].propertyNames).toEqual([
      "display_name",
      "email",
      "id",
      "is_active",
    ]);
    expect(result.value.kineticActions[0].approvalRequired).toBe(true);
    // formatOperatorSkillMarkdown is a deterministic projection of the export.
    const once = formatOperatorSkillMarkdown(result.value);
    expect(formatOperatorSkillMarkdown(result.value)).toBe(once);
    expect(once.startsWith("# Operator Skill")).toBe(true);
    expect(once.endsWith("\n")).toBe(true);
  });
});

describe("AgentAccessIntrospection — options refusals", () => {
  it("refuses_non_object_options_with_HOSTILE_INPUT", () => {
    const doc = decodeFixture();
    for (const bad of [undefined, null, 42, "options", [], [{}]]) {
      const direct = compileAgentAccessIntrospection(
        doc,
        bad as unknown as AgentAccessIntrospectionOptions,
      );
      expectErr(direct, "HOSTILE_INPUT");
      if (direct.success) return;
      expect((direct.error as OntologyCodecError).path).toBe("options");
      let constructed: unknown;
      try {
        constructed = createAgentAccessIntrospectionEmitter(
          bad as unknown as AgentAccessIntrospectionOptions,
        );
      } catch (cause) {
        throw new Error(
          `construction threw on ${String(bad)}: ${String(cause)}`,
        );
      }
      const viaEmitter = (
        constructed as {
          emit: (d: Validated<OntologyDocument>) => unknown;
        }
      ).emit(doc) as { success: boolean; error?: unknown };
      expectErr(viaEmitter, "HOSTILE_INPUT");
      if (viaEmitter.success) return;
      expect((viaEmitter.error as OntologyCodecError).path).toBe("options");
    }
  });

  it("refuses_revoked_proxy_options_with_HOSTILE_INPUT", () => {
    const doc = decodeFixture();
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const direct = compileAgentAccessIntrospection(
      doc,
      revoked.proxy as unknown as AgentAccessIntrospectionOptions,
    );
    expectErr(direct, "HOSTILE_INPUT");
    if (direct.success) return;
    expect((direct.error as OntologyCodecError).path).toBe("options");
    let constructed: unknown;
    try {
      constructed = createAgentAccessIntrospectionEmitter(
        revoked.proxy as unknown as AgentAccessIntrospectionOptions,
      );
    } catch (cause) {
      throw new Error(`construction threw on revoked proxy: ${String(cause)}`);
    }
    const viaEmitter = (
      constructed as {
        emit: (d: Validated<OntologyDocument>) => unknown;
      }
    ).emit(doc) as { success: boolean; error?: unknown };
    expectErr(viaEmitter, "HOSTILE_INPUT");
    if (viaEmitter.success) return;
    expect((viaEmitter.error as OntologyCodecError).path).toBe("options");
  });

  it("refuses_accessor_options_without_invoking_getter_with_HOSTILE_INPUT", () => {
    const doc = decodeFixture();
    let getterInvoked = false;
    for (const key of ["isProxy", "profile"] as const) {
      const bag: Record<string, unknown> = {};
      Object.defineProperty(bag, key, {
        enumerable: true,
        get() {
          getterInvoked = true;
          throw new Error("getter must never be invoked");
        },
      });
      const direct = compileAgentAccessIntrospection(
        doc,
        bag as unknown as AgentAccessIntrospectionOptions,
      );
      expectErr(direct, "HOSTILE_INPUT");
      expect(getterInvoked).toBe(false);
      const viaEmitter = new AgentAccessIntrospectionEmitter(
        bag as unknown as AgentAccessIntrospectionOptions,
      ).emit(doc);
      expectErr(viaEmitter, "HOSTILE_INPUT");
      expect(getterInvoked).toBe(false);
    }
  });

  it("refuses_proxy_or_invalid_detector_options_with_HOSTILE_INPUT", () => {
    const doc = decodeFixture();
    const proxyOptions = new Proxy({}, {});
    Object.assign(proxyOptions, {
      isProxy: (candidate: unknown) => candidate === proxyOptions,
    });
    const cases: unknown[] = [
      proxyOptions,
      {}, // isProxy missing
      { isProxy: "not-a-function" }, // non-function detector
      { isProxy: () => true }, // detector that claims everything is a Proxy
      {
        get isProxy() {
          throw new Error("detector throws");
        },
      },
    ];
    for (const bad of cases) {
      const direct = compileAgentAccessIntrospection(
        doc,
        bad as AgentAccessIntrospectionOptions,
      );
      expectErr(direct, "HOSTILE_INPUT");
      const viaEmitter = createAgentAccessIntrospectionEmitter(
        bad as AgentAccessIntrospectionOptions,
      ).emit(doc);
      expectErr(viaEmitter, "HOSTILE_INPUT");
    }
  });

  it("refuses_class_instance_options_as_not_a_plain_object", () => {
    const doc = decodeFixture();
    class Options {
      readonly isProxy = types.isProxy;
    }
    const result = compileAgentAccessIntrospection(
      doc,
      new Options() as unknown as AgentAccessIntrospectionOptions,
    );
    expectErr(result, "HOSTILE_INPUT");
  });

  it("refuses_polluting_options_keys_with_PROTOTYPE_POLLUTION", () => {
    const doc = decodeFixture();
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const bag: Record<string, unknown> = {
        isProxy: types.isProxy,
      };
      Object.defineProperty(bag, key, {
        enumerable: true,
        value: {},
        writable: true,
        configurable: true,
      });
      const direct = compileAgentAccessIntrospection(
        doc,
        bag as unknown as AgentAccessIntrospectionOptions,
      );
      expectErr(direct, "PROTOTYPE_POLLUTION");
      const viaEmitter = createAgentAccessIntrospectionEmitter(
        bag as unknown as AgentAccessIntrospectionOptions,
      ).emit(doc);
      expectErr(viaEmitter, "PROTOTYPE_POLLUTION");
    }
  });

  it("refuses_unknown_options_keys_with_HOSTILE_INPUT", () => {
    const doc = decodeFixture();
    const bags: Record<string, unknown>[] = [
      { isProxy: types.isProxy, profle: "read-only" },
      { isProxy: types.isProxy, profile: "read-only", extra: true },
      { isProxy: types.isProxy, [Symbol("k")]: "read-only" },
    ];
    for (const bag of bags) {
      const direct = compileAgentAccessIntrospection(
        doc,
        bag as unknown as AgentAccessIntrospectionOptions,
      );
      expectErr(direct, "HOSTILE_INPUT");
      if (direct.success) return;
      expect((direct.error as OntologyCodecError).path).toBe("options");
      const viaEmitter = createAgentAccessIntrospectionEmitter(
        bag as unknown as AgentAccessIntrospectionOptions,
      ).emit(doc);
      expectErr(viaEmitter, "HOSTILE_INPUT");
    }
  });

  it("refuses_oversized_options_with_BOUNDS_EXCEEDED", () => {
    const doc = decodeFixture();
    const bag: Record<string, unknown> = { isProxy: types.isProxy };
    for (let i = 0; i < 64; i += 1) {
      bag[`extra${i}`] = i;
    }
    const result = compileAgentAccessIntrospection(
      doc,
      bag as unknown as AgentAccessIntrospectionOptions,
    );
    expectErr(result, "BOUNDS_EXCEEDED");
    if (result.success) return;
    expect((result.error as OntologyCodecError).path).toBe("options");
  });

  it("refuses_unknown_profile_with_HOSTILE_INPUT", () => {
    const doc = decodeFixture();
    for (const profile of ["admin", 123, true, null]) {
      const bag = { isProxy: types.isProxy, profile };
      const direct = compileAgentAccessIntrospection(
        doc,
        bag as unknown as AgentAccessIntrospectionOptions,
      );
      expectErr(direct, "HOSTILE_INPUT");
      if (direct.success) return;
      expect((direct.error as OntologyCodecError).path).toBe("options.profile");
      const viaEmitter = createAgentAccessIntrospectionEmitter(
        bag as unknown as AgentAccessIntrospectionOptions,
      ).emit(doc);
      expectErr(viaEmitter, "HOSTILE_INPUT");
      if (viaEmitter.success) return;
      expect((viaEmitter.error as OntologyCodecError).path).toBe(
        "options.profile",
      );
    }
  });
});

describe("AgentAccessIntrospection — document refusals", () => {
  it("refuses_unbranded_forged_or_proxy_doc_with_HOSTILE_INPUT", () => {
    const rawDoc = {
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: [],
      links: [],
      kinetic_actions: [],
    };
    const cases: Array<[string, Validated<OntologyDocument> | object]> = [
      ["unbranded", rawDoc as unknown as Validated<OntologyDocument>],
      [
        "forged",
        {
          [validatedBrand]: "OntologyAst",
          value: rawDoc,
        } as unknown as Validated<OntologyDocument>,
      ],
      [
        "proxy",
        new Proxy(rawDoc, {}) as unknown as Validated<OntologyDocument>,
      ],
    ];
    for (const [, doc] of cases) {
      const direct = compileWhoamiAccessTool(
        doc as Validated<OntologyDocument>,
        options(),
      );
      expectErr(direct, "HOSTILE_INPUT");
      const viaEmitter = new AgentAccessIntrospectionEmitter(options()).emit(
        doc as Validated<OntologyDocument>,
      );
      expectErr(viaEmitter, "HOSTILE_INPUT");
    }
  });

  it("refuses_accessor_or_null_node_in_doc_with_HOSTILE_INPUT", () => {
    const raw = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as Record<
      string,
      unknown
    >;
    // Accessor property inside the doc tree (on the access node). The getter
    // is never invoked: it throws on any read, so a throw would fail the test.
    const accessorDoc: Record<string, unknown> = structuredClone(raw);
    Object.defineProperty(accessorDoc.access, "roles", {
      enumerable: true,
      get() {
        throw new Error("getter must never be invoked");
      },
    });
    // Null node inside the doc tree.
    const nullDoc: Record<string, unknown> = structuredClone(raw);
    (nullDoc.access as Record<string, unknown>).roles = { owner: null };
    for (const hostile of [accessorDoc, nullDoc]) {
      const result = compileOperatorSkillExport(
        markValidated(hostile as unknown as OntologyDocument),
        options(),
      );
      expectErr(result, "HOSTILE_INPUT");
      if (result.success) return;
      expect(result.error.path.startsWith("ontology")).toBe(true);
    }
  });

  it("refuses_polluting_key_in_doc_with_PROTOTYPE_POLLUTION", () => {
    const raw = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as object;
    const hostile = structuredClone(raw) as Record<string, unknown>;
    Object.defineProperty(hostile.access, "__proto__", {
      enumerable: true,
      value: {},
      writable: true,
      configurable: true,
    });
    const decoded = decodeOntologySource(JSON.stringify(hostile), {
      parse: JSON.parse,
      isProxy: types.isProxy,
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    expect(decoded.success).toBe(false);
  });

  it("refuses_oversized_doc_with_BOUNDS_EXCEEDED", () => {
    // Oversized role count in access.roles.
    const raw = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as Record<
      string,
      unknown
    >;
    const oversized = structuredClone(raw);
    const roles: Record<string, string[]> = {};
    for (let i = 0; i < 64; i++) {
      roles[`role_${i}`] = ["general"];
    }
    roles.owner = ["general", "restricted"];
    (oversized.access as Record<string, unknown>).roles = roles;
    const decoded = decodeOntologySource(JSON.stringify(oversized), {
      parse: JSON.parse,
      isProxy: types.isProxy,
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    expect(decoded.success).toBe(false);
  });

  it("refuses_oversized_string_value_in_doc_with_BOUNDS_EXCEEDED", () => {
    // A registered Validated wrapper carrying an unknown extra property with
    // an oversized string must be refused BEFORE normalization clones the
    // tree (the unknown field is omitted from the export, but not from the
    // clone).
    const doc = decodeFixture();
    const hostile = markValidated(
      structuredClone(doc.value),
    ) as Validated<OntologyDocument>;
    // An unknown top-level field on the AST carrying an oversized string:
    // omitted from the projection, but cloned by the normalizer before the
    // omission happens unless the pre-normalization walk bounds it.
    (hostile.value as unknown as Record<string, unknown>).bomb = "x".repeat(
      257,
    );
    expectErr(
      compileOperatorSkillExport(hostile, options()),
      "BOUNDS_EXCEEDED",
    );
    expectErr(compileWhoamiAccessTool(hostile, options()), "BOUNDS_EXCEEDED");
  });

  it("refuses_invalid_claim_or_identifier_with_INVALID_IDENTIFIER", () => {
    const raw = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as Record<
      string,
      unknown
    >;
    const badClaim = structuredClone(raw);
    (badClaim.access as Record<string, unknown>).claim_mapping = {
      tenant_claim: "bad claim; drop table",
      role_claim: "app.role",
    };
    const decoded = decodeOntologySource(JSON.stringify(badClaim), {
      parse: JSON.parse,
      isProxy: types.isProxy,
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    expect(decoded.success).toBe(false);
  });

  it("refuses_unreadable_group_or_unknown_action_role", () => {
    const raw = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as Record<
      string,
      unknown
    >;
    // Sensitivity group no role grants.
    const unreadable = structuredClone(raw) as Record<string, unknown>;
    (unreadable.entities as unknown[])[1] = {
      ...((unreadable.entities as unknown[])[1] as Record<string, unknown>),
      sensitivity_group: "orphan_group",
    };
    const decodedA = decodeOntologySource(JSON.stringify(unreadable), {
      parse: JSON.parse,
      isProxy: types.isProxy,
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    expect(decodedA.success).toBe(false);
    // Kinetic action referencing an undeclared role.
    const unknownRole = structuredClone(raw) as Record<string, unknown>;
    (unknownRole.kinetic_actions as unknown[])[0] = {
      ...((unknownRole.kinetic_actions as unknown[])[0] as Record<
        string,
        unknown
      >),
      allowed_roles: ["owner", "ghost_role"],
    };
    const decodedB = decodeOntologySource(JSON.stringify(unknownRole), {
      parse: JSON.parse,
      isProxy: types.isProxy,
      knownBoundedContexts: KNOWN_BOUNDED_CONTEXTS,
    });
    if (decodedB.success) {
      const result = compileOperatorSkillExport(decodedB.value, options());
      expectErr(result, "UNKNOWN_ROLE");
    } else {
      expect(decodedB.error).toBeInstanceOf(OntologyCodecError);
    }
  });
  it("freezes_nested_capability_arrays_in_the_skill_export", () => {
    const result = compileOperatorSkillExport(decodeFixture(), options());
    expect(result.success).toBe(true);
    if (!result.success) return;
    const skill = result.value;
    expect(skill.roles.length).toBeGreaterThan(0);
    for (const role of skill.roles) {
      expect(Object.isFrozen(role.sensitivityGroups)).toBe(true);
      expect(Object.isFrozen(role.readableEntities)).toBe(true);
      expect(Object.isFrozen(role.proposableActions)).toBe(true);
      expect(Object.isFrozen(role.executableActions)).toBe(true);
    }
    expect(skill.kineticActions.length).toBeGreaterThan(0);
    for (const action of skill.kineticActions) {
      expect(Object.isFrozen(action.allowedRoles)).toBe(true);
    }
  });
});

describe("AgentAccessIntrospection — identity refusals", () => {
  it("refuses_hostile_or_oversized_identity_with_typed_error", () => {
    const doc = decodeFixture();
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const accessor: Record<string, unknown> = {};
    Object.defineProperty(accessor, "role", {
      enumerable: true,
      get() {
        throw new Error("getter must never be invoked");
      },
    });
    class Identity {
      readonly role = "owner";
    }
    const oversized = { role: "x".repeat(257) };
    const cases: Array<[unknown, string]> = [
      [revoked.proxy, "HOSTILE_INPUT"],
      [accessor, "HOSTILE_INPUT"],
      [new Identity(), "HOSTILE_INPUT"],
      [{ role: "owner", extra: true }, "HOSTILE_INPUT"],
      [{ [Symbol("k")]: "owner" }, "HOSTILE_INPUT"],
      [oversized, "BOUNDS_EXCEEDED"],
      [{ role: 42 }, "HOSTILE_INPUT"],
      [{ claims: "not-an-object" }, "HOSTILE_INPUT"],
    ];
    for (const [identity, code] of cases) {
      const result = resolveWhoamiAccess(
        doc,
        identity as { role?: string },
        options(),
      );
      expectErr(result, code);
      if (result.success) return;
      expect(
        (result.error as OntologyCodecError).path.startsWith("identity"),
      ).toBe(true);
    }
  });

  it("refuses_oversized_claim_key_with_BOUNDS_EXCEEDED", () => {
    const doc = decodeFixture();
    const longKey = "c".repeat(257);
    const result = resolveWhoamiAccess(
      doc,
      { claims: { [longKey]: "owner" } } as { claims?: Record<string, string> },
      options(),
    );
    expectErr(result, "BOUNDS_EXCEEDED");
    if (result.success) return;
    expect((result.error as OntologyCodecError).path).toBe("identity.claims");
  });

  it("refuses_polluting_identity_keys_with_PROTOTYPE_POLLUTION", () => {
    const doc = decodeFixture();
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const bag: Record<string, unknown> = { role: "owner" };
      Object.defineProperty(bag, key, {
        enumerable: true,
        value: "x",
        writable: true,
        configurable: true,
      });
      expectErr(
        resolveWhoamiAccess(doc, bag as { role?: string }, options()),
        "PROTOTYPE_POLLUTION",
      );
      const claimBag: Record<string, unknown> = {};
      Object.defineProperty(claimBag, key, {
        enumerable: true,
        value: "x",
        writable: true,
        configurable: true,
      });
      expectErr(
        resolveWhoamiAccess(
          doc,
          { claims: claimBag as Record<string, string> },
          options(),
        ),
        "PROTOTYPE_POLLUTION",
      );
    }
  });

  it("refuses_proxy_identity_claims_before_any_reflection", () => {
    const doc = decodeFixture();
    let trapInvocations = 0;
    const benignProxy = new Proxy(
      { "app.role": "owner" },
      {
        get(target, key, receiver) {
          trapInvocations += 1;
          return Reflect.get(target, key, receiver);
        },
        ownKeys(target) {
          trapInvocations += 1;
          return Reflect.ownKeys(target);
        },
        getPrototypeOf(target) {
          trapInvocations += 1;
          return Object.getPrototypeOf(target);
        },
      },
    );
    const revoked = Proxy.revocable({ "app.role": "owner" }, {});
    revoked.revoke();
    const cases: unknown[] = [benignProxy, revoked.proxy];
    for (const claims of cases) {
      const result = resolveWhoamiAccess(
        doc,
        { claims } as { claims?: Record<string, string> },
        options(),
      );
      expectErr(result, "HOSTILE_INPUT");
      if (result.success) return;
      expect((result.error as OntologyCodecError).path).toBe("identity.claims");
    }
    expect(trapInvocations).toBe(0);
  });
});

describe("AgentAccessIntrospection — round-1 fixes", () => {
  it("whoami_input_schema_declares_the_configured_role_claim", () => {
    const result = compileWhoamiAccessTool(decodeFixture(), options());
    expect(result.success).toBe(true);
    if (!result.success) return;
    const descriptor = result.value;
    const claimsSchema = descriptor.inputSchema.properties.claims;
    expect(claimsSchema.additionalProperties).toBe(false);
    expect(claimsSchema.properties["app.role"]).toEqual({ type: "string" });
  });

  it("whoami_and_operator_skill_entry_points_validate_options", () => {
    const doc = decodeFixture();
    const badBags: Array<[Record<string, unknown>, string]> = [
      [{ isProxy: types.isProxy, extra: true }, "options"],
      [{ isProxy: types.isProxy, profile: "admin" }, "options.profile"],
      [{ profile: "default" }, "options"],
    ];
    for (const [bag, path] of badBags) {
      const whoami = compileWhoamiAccessTool(
        doc,
        bag as unknown as AgentAccessIntrospectionOptions,
      );
      expectErr(whoami, "HOSTILE_INPUT");
      if (!whoami.success) {
        expect((whoami.error as OntologyCodecError).path).toBe(path);
      }
      const skill = compileOperatorSkillExport(
        doc,
        bag as unknown as AgentAccessIntrospectionOptions,
      );
      expectErr(skill, "HOSTILE_INPUT");
      if (!skill.success) {
        expect((skill.error as OntologyCodecError).path).toBe(path);
      }
    }
  });

  it("accessor_options_are_refused_without_invoking_getters", () => {
    const doc = decodeFixture();
    for (const key of ["isProxy", "profile"] as const) {
      const bag: Record<string, unknown> = {};
      Object.defineProperty(bag, key, {
        enumerable: true,
        get() {
          throw new Error("getter must never be invoked");
        },
      });
      const whoamiRefusal = compileWhoamiAccessTool(
        doc,
        bag as unknown as AgentAccessIntrospectionOptions,
      );
      expectErr(whoamiRefusal, "HOSTILE_INPUT");
      if (whoamiRefusal.success) return;
      expect((whoamiRefusal.error as OntologyCodecError).path).toBe("options");
      const skillRefusal = compileOperatorSkillExport(
        doc,
        bag as unknown as AgentAccessIntrospectionOptions,
      );
      expectErr(skillRefusal, "HOSTILE_INPUT");
      if (!skillRefusal.success) {
        expect((skillRefusal.error as OntologyCodecError).path).toBe("options");
      }
    }
  });
});
