import { types } from "node:util";
import { describe, expect, it } from "vitest";
import {
  decodeOntologySource,
  diffOntologyMigrations,
  planOntologyChange,
  planOntologyFileChange,
  serializeOntologyChangePlan,
} from "../src/index.js";
import { destructiveAllowances } from "../src/core/OntologyChangePlan.js";

// The texts are JSON, so `JSON.parse` is the parser.
const entity = (name: string) => ({
  name,
  bounded_context: "intake",
  sensitivity_group: "general",
  identity_keys: ["id"],
  provenance: ["seed"],
  properties: { id: { type: "uuid" } },
});
const link = (cardinality: string) => ({
  name: "billedTo",
  from: "Invoice",
  to: "Customer",
  cardinality,
  join: { from_field: "id", to_field: "id" },
  provenance: ["seed"],
});
const text = (links: unknown[] = []) =>
  JSON.stringify({
    schema_version: "1.0",
    access: { roles: { owner: ["general"] } },
    entities: [entity("Customer"), entity("Invoice")],
    links,
    kinetic_actions: [],
  });
const version = (source: string) => ({
  text: source,
  knownBoundedContexts: new Set(["intake"]),
});
const plan = (before: string, after: string, now?: () => number) =>
  planOntologyFileChange({
    before: version(before),
    after: version(after),
    parse: JSON.parse,
    now,
  });

describe("planOntologyFileChange", () => {
  it.each(["one_to_one", "one_to_many", "many_to_one", "many_to_many"])(
    "a %s link has the names that the migration writes",
    (cardinality) => {
      const added = plan(text(), text([link(cardinality)]));
      expect(added.success).toBe(true);
      if (!added.success) return;
      const [found] = added.value.links;
      expect(found!.kind).toBe("added");
      const sql = sqlOf(text(), text([link(cardinality)]));
      for (const name of [
        `"${found!.tableId}"`,
        ...found!.columns.map((column) => `"${column}"`),
        ...found!.foreignKeys.map((key) => `"${key.name}"`),
      ]) {
        expect(sql).toContain(name);
      }
      expect(found!.uniqueIndex !== undefined).toBe(
        cardinality === "one_to_one" || cardinality === "many_to_many",
      );
      if (found!.uniqueIndex) expect(sql).toContain(found!.uniqueIndex);
    },
  );

  it("lists a dropped link instead of refusing it", () => {
    const dropped = plan(text([link("many_to_one")]), text());
    expect(dropped.success && dropped.value.links).toMatchObject([
      { kind: "removed", link: "billedTo", tableId: "invoice" },
    ]);
  });

  it("says whether an added link's table already exists", () => {
    const holder = (cardinality: string, before: string) => {
      const result = plan(before, text([link(cardinality)]));
      return result.success && result.value.links[0]!.onExistingTable;
    };
    const empty = JSON.stringify({ ...JSON.parse(text()), entities: [] });
    expect(holder("many_to_one", text())).toBe(true);
    expect(holder("many_to_one", empty)).toBe(false);
    expect(holder("many_to_many", text())).toBe(false);
  });

  it("lists the identity keys that change on a table", () => {
    const keys = (list: string[]) => {
      const doc = JSON.parse(text());
      doc.entities[0].identity_keys = list;
      return JSON.stringify(doc);
    };
    const changed = (before: string[], after: string[]) => {
      const result = plan(keys(before), keys(after));
      return result.success && result.value.identityKeys;
    };
    expect(changed(["id"], ["id"])).toEqual([]);
    expect(changed([], ["id"])).toEqual([
      { tableId: "customer", replaced: false },
    ]);
    expect(changed(["id"], [])).toEqual([
      { tableId: "customer", replaced: true },
    ]);
  });

  it.each([
    ["before", "{}", text()],
    ["after", text(), "{}"],
  ])("names the version that does not decode: %s", (stage, before, after) => {
    const result = plan(before, after);
    expect(!result.success && result.error.stage).toBe(stage);
  });

  it("checks each version against its own contexts", () => {
    const result = planOntologyFileChange({
      before: version(text()),
      after: { text: text(), knownBoundedContexts: new Set(["sales"]) },
      parse: JSON.parse,
    });
    expect(!result.success && result.error).toMatchObject({
      stage: "after",
      error: { code: "UNKNOWN_BOUNDED_CONTEXT" },
    });
  });

  it("returns the time budget as a refusal of the plan", () => {
    let time = 0;
    const result = plan(text(), text(), () => (time += 10_000));
    expect(!result.success && result.error).toMatchObject({
      stage: "plan",
      error: { code: "BOUNDS_EXCEEDED" },
    });
  });
});

function decode(source: string) {
  const decoded = decodeOntologySource(source, {
    parse: JSON.parse,
    knownBoundedContexts: new Set(["intake"]),
    isProxy: types.isProxy,
  });
  if (!decoded.success) throw decoded.error;
  return decoded.value;
}

/** The migration between two sources, with every removal allowed. */
function sqlOf(before: string, after: string): string {
  const [old, now] = [decode(before), decode(after)];
  const result = diffOntologyMigrations(old, now, {
    isProxy: types.isProxy,
    allowDestructive: destructiveAllowances(old.value, now.value),
  });
  if (!result.success) throw result.error;
  return result.value.files[0]!.content;
}

describe("columns that a change keeps", () => {
  const target = (name: string, id = "uuid") => ({
    ...entity(name),
    properties: { id: { type: id } },
  });
  const doc = (links: unknown[], invoice: Record<string, unknown> = {}) =>
    JSON.stringify({
      ...JSON.parse(text(links)),
      entities: [
        target("Customer"),
        {
          ...entity("Invoice"),
          properties: { id: { type: "uuid" }, ...invoice },
        },
      ],
    });
  const named = (name: string, cardinality = "many_to_one") => ({
    ...link(cardinality),
    name,
  });
  const change = (before: string, after: string) => {
    const result = plan(before, after);
    if (!result.success) throw result.error.error;
    return result.value;
  };
  const destructive = (value: ReturnType<typeof change>) =>
    value.report.consequences
      .filter((c) => c.kind === "new_destructive_migration")
      .map((c) => c.subject);

  it.each([
    ["many_to_one", "many_to_one"],
    ["many_to_one", "one_to_one"],
    ["one_to_one", "many_to_one"],
    ["many_to_many", "many_to_many"],
  ])("a %s link renamed as %s", (old, now) => {
    const value = change(doc([named("a", old)]), doc([named("b", now)]));
    expect(value.kept).toMatchObject([
      { kind: "renamed_link", from: { link: "a" }, to: { link: "b" } },
    ]);
    expect(value.changes).toEqual([]);
    expect(value.links).toEqual([]);
  });

  const property = { customer_id: { type: "uuid" } };

  it("a property that becomes a link, and back", () => {
    for (const [before, after, kind] of [
      [doc([], property), doc([named("a")]), "property_to_link"],
      [doc([named("a")]), doc([], property), "link_to_property"],
    ] as const) {
      const value = change(before, after);
      expect(value.kept).toMatchObject([{ kind, column: "customer_id" }]);
      expect(value.changes).toEqual([]);
    }
  });

  const linked = (cardinality: string, name = "a") =>
    doc([named(name, cardinality)]);
  it.each([
    ["a renamed 1:1 link", "one_to_one", "one_to_one"],
    ["a renamed 1:N link", "one_to_many", "one_to_many"],
    ["a renamed N:1 link", "many_to_one", "many_to_one"],
    ["a renamed N:N link", "many_to_many", "many_to_many"],
    ["a renamed link with another cardinality", "many_to_one", "one_to_one"],
    ["a property that becomes a link", "property", "many_to_one"],
    ["a link that becomes a property", "many_to_one", "property"],
  ])("%s: what the SQL drops, the report marks", (_name, old, now) => {
    const before = old === "property" ? doc([], property) : linked(old);
    const after = now === "property" ? doc([], property) : linked(now, "b");
    expect(sqlOf(before, after)).toMatch(/DROP (TABLE|COLUMN)/);
    const value = change(before, after);
    expect(value.kept).toHaveLength(1);
    expect(destructive(value)).toEqual([
      old === "property" ? "drop_field:Invoice.customer_id" : "drop_link:a",
    ]);
    // The report and its JSON are the plan's own.
    const planned = planOntologyChange(decode(before), decode(after), {
      isProxy: types.isProxy,
    });
    if (!planned.success) throw planned.error;
    expect(value.report).toEqual(planned.value);
    expect(value.json).toContain("new_destructive_migration");
    const json = serializeOntologyChangePlan(planned.value, {
      isProxy: types.isProxy,
    });
    if (!json.success) throw json.error;
    expect(value.json).toBe(json.value);
  });

  it("a property of another type is still a drop", () => {
    const value = change(
      doc([], { customer_id: { type: "string" } }),
      doc([named("a")]),
    );
    expect(value.kept).toEqual([]);
    expect(destructive(value)).toEqual(["drop_field:Invoice.customer_id"]);
  });

  it("a link to another target is still a drop", () => {
    const two = JSON.parse(doc([named("a")]));
    two.entities.push(target("Vendor"));
    const before = JSON.stringify(two);
    two.links = [{ ...named("b"), to: "Vendor" }];
    const value = change(before, JSON.stringify(two));
    expect(value.kept).toEqual([]);
    expect(destructive(value)).toEqual(["drop_link:a"]);
  });

  /** `doc` with one more entity. */
  const withEntity = (source: string, name: string, extra = {}) => {
    const parsed = JSON.parse(source);
    parsed.entities.push({
      ...entity(name),
      properties: { id: { type: "uuid" }, ...extra },
    });
    return JSON.stringify(parsed);
  };

  it("the same column name on another table is not a rename", () => {
    const value = change(
      withEntity(doc([named("a")]), "Order"),
      withEntity(doc([{ ...named("b"), from: "Order" }]), "Order"),
    );
    expect(value.kept).toEqual([]);
    expect(destructive(value)).toEqual(["drop_link:a"]);
  });

  it("a property on another table does not become the link", () => {
    const value = change(
      withEntity(doc([]), "Order", property),
      withEntity(doc([named("a")]), "Order"),
    );
    expect(value.kept).toEqual([]);
    expect(destructive(value)).toEqual(["drop_field:Order.customer_id"]);
  });

  it("a property of another name does not become the link", () => {
    const value = change(
      doc([], { other_id: { type: "uuid" } }),
      doc([named("a")]),
    );
    expect(value.kept).toEqual([]);
    expect(destructive(value)).toEqual(["drop_field:Invoice.other_id"]);
  });

  it("a junction link does not take a property's place", () => {
    const value = change(doc([], property), doc([named("a", "many_to_many")]));
    expect(value.kept).toEqual([]);
    expect(destructive(value)).toEqual(["drop_field:Invoice.customer_id"]);
  });

  it("names the policies that stay as they were, not one whose access changes", () => {
    const linked = (name: string) => doc([named(name, "many_to_many")]);
    expect(change(linked("a"), linked("b")).unchangedPolicies).toContain(
      "invoice_customer.invoice_customer_role_read",
    );
    const spelled = doc([]).replace('"name":"Customer"', '"name":"customer"');
    expect(change(doc([]), spelled).unchangedPolicies).toContain(
      "customer.customer_role_read",
    );
    const access = JSON.parse(spelled);
    access.access.roles = { owner: ["general"], clerk: ["billing"] };
    access.entities[0].sensitivity_group = "billing";
    const changed = change(doc([]), JSON.stringify(access)).unchangedPolicies;
    expect(changed).toContain("customer.customer_tenant_isolation");
    expect(changed).not.toContain("customer.customer_role_read");
  });

  it("names what each key of a link references", () => {
    const [found] = change(doc([]), doc([named("a")])).links;
    expect(found!.foreignKeys.map((key) => key.references)).toEqual([
      "customer.id",
      "customer.tenant_ref",
    ]);
  });

  it("says which removed link's table goes with it", () => {
    const goes = (before: string, after: string) =>
      change(before, after).links.map((l) => l.tableGoes);
    expect(goes(doc([named("a")]), doc([]))).toEqual([false]);
    expect(goes(doc([named("a", "many_to_many")]), doc([]))).toEqual([true]);
    const none = JSON.stringify({ ...JSON.parse(doc([])), entities: [] });
    expect(goes(doc([named("a")]), none)).toEqual([true]);
  });

  it("names the enum properties of a removed entity", () => {
    const state = { state: { type: "enum", enum_values: ["open"] } };
    const gone = JSON.parse(doc([], state));
    gone.entities.pop();
    expect(
      change(doc([], state), JSON.stringify(gone)).removedTableEnums,
    ).toEqual(["invoice.state"]);
  });

  it("lists the files that the generator writes", () => {
    expect([...change(text(), text()).generatedFiles].sort()).toEqual([
      "contracts.ts",
      "rls.sql",
      "schema.ts",
      "verify.ts",
    ]);
  });

  it("sees identity keys in another order as a change", () => {
    const keys = (list: string[]) =>
      doc([], { email: { type: "string" } }).replace(
        '"name":"Invoice","bounded_context":"intake","sensitivity_group":"general","identity_keys":["id"]',
        `"name":"Invoice","bounded_context":"intake","sensitivity_group":"general","identity_keys":${JSON.stringify(list)}`,
      );
    expect(
      change(keys(["email", "id"]), keys(["id", "email"])).identityKeys,
    ).toEqual([{ tableId: "invoice", replaced: true }]);
  });
});
