// packages/ontology/__tests__/LinkTablePolicies.test.ts
//
// Row-level policies for every generated table, link tables of many-to-many
// links included: compiled SQL, change plan, deploy payloads, migration and
// proposal branch.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { types } from "node:util";
import { describe, it } from "vitest";
import {
  compilePostgresRlsPolicies,
  compileProposalBranch,
  createPostgresTargetEmitter,
  decodeOntologySource,
  diffOntologyMigrations,
  planOntologyChange,
  planOntologyDeploy,
  serializeOntologyDeployPlan,
  type OntologyDocument,
  type OntologyLink,
  type Validated,
} from "../src/index.js";

const isProxy = types.isProxy;
const sha256 = (input: string): string =>
  createHash("sha256").update(input).digest("hex");

type Cardinality = OntologyLink["cardinality"];

function entity(name: string, group: string) {
  return {
    name,
    bounded_context: "intake",
    sensitivity_group: group,
    identity_keys: ["code"],
    provenance: ["seed"],
    properties: { code: { type: "string" as const } },
  };
}

function link(
  name: string,
  from: string,
  to: string,
  cardinality: Cardinality = "many_to_many",
): OntologyLink {
  return {
    name,
    from,
    to,
    cardinality,
    join: { from_field: "code", to_field: "code" },
  };
}

function decode(raw: unknown): Validated<OntologyDocument> {
  const result = decodeOntologySource(JSON.stringify(raw), {
    parse: JSON.parse,
    isProxy,
    knownBoundedContexts: new Set(["intake"]),
  });
  if (!result.success) throw new Error(String(result.error));
  return result.value;
}

function ontology(
  links: OntologyLink[],
  roles: Record<string, string[]> = {
    owner: ["general", "restricted"],
    clerk: ["general"],
  },
): Validated<OntologyDocument> {
  return decode({
    schema_version: "1.0",
    access: { roles },
    entities: [entity("Customer", "general"), entity("Project", "restricted")],
    links,
    kinetic_actions: [],
  });
}

function value<T>(result: { success: boolean; value?: T; error?: unknown }): T {
  if (!result.success) throw new Error(String(result.error));
  return result.value as T;
}

const rlsSql = (doc: Validated<OntologyDocument>): string =>
  value(compilePostgresRlsPolicies(doc, { isProxy }));

function schemaTables(doc: Validated<OntologyDocument>): string[] {
  const files = value(createPostgresTargetEmitter({ isProxy }).emit(doc));
  const schema = files.find((file) => file.path === "schema.ts");
  assert.ok(schema);
  return [...schema.content.matchAll(/pgTable\("([^"]+)"/g)].map((m) => m[1]!);
}

/** A small seeded generator, so a failing document can be replayed. */
function generated(seed: number): Validated<OntologyDocument> {
  let state = seed + 1;
  const next = (bound: number): number => {
    state = (state * 48271) % 2147483647;
    return state % bound;
  };
  const names = ["Account", "UserProfile", "Ledger", "Asset", "Team"].slice(
    0,
    1 + next(5),
  );
  const groups = ["general", "restricted", "secret"];
  const links: OntologyLink[] = [];
  const pairs = new Set<string>();
  const linkCount = next(6);
  for (let i = 0; i < linkCount; i++) {
    const from = names[next(names.length)]!;
    const to = names[next(names.length)]!;
    // One many-to-many per unordered pair; one self link per entity.
    const pair = [from, to].sort().join("|");
    if (pairs.has(pair)) continue;
    pairs.add(pair);
    links.push(link(`LINK_${i}`, from, to));
  }
  return decode({
    schema_version: "1.0",
    access: {
      roles: {
        admin: groups,
        analyst: ["general", "restricted"],
        clerk: ["general"],
        auditor: ["secret"],
      },
    },
    entities: names.map((name) => entity(name, groups[next(3)]!)),
    links,
    kinetic_actions: [],
  });
}

describe("link table policies", () => {
  it("every table in the emitted schema has row security enabled, forced, and a tenant rule", () => {
    let linked = 0;
    let unlinked = 0;
    for (let seed = 0; seed < 300; seed++) {
      const doc = generated(seed);
      if (doc.value.links.length === 0) unlinked += 1;
      else linked += 1;
      const sql = rlsSql(doc);
      for (const table of schemaTables(doc)) {
        for (const statement of [
          `ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`,
          `ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`,
          `CREATE POLICY "${table}_tenant_isolation" ON "${table}" AS RESTRICTIVE FOR ALL USING (tenant_id = `,
        ]) {
          assert.ok(sql.includes(statement), `seed ${seed}: ${statement}`);
        }
      }
    }
    assert.ok(linked > 50 && unlinked > 20, `${linked}/${unlinked}`);
  });

  it("a role that can read only one side of a link cannot read the link table", () => {
    const sql = rlsSql(ontology([link("HAS", "Customer", "Project")]));
    assert.ok(
      sql.includes(
        `CREATE POLICY "customer_project_role_read" ON "customer_project" AS PERMISSIVE FOR SELECT USING (current_setting('app.role', true) IN ('owner'));`,
      ),
    );
  });

  it("a link with no common reader grants no role", () => {
    const sql = rlsSql(
      ontology([link("HAS", "Customer", "Project")], {
        owner: ["restricted"],
        clerk: ["general"],
      }),
    );
    assert.ok(
      sql.includes(
        `CREATE POLICY "customer_project_role_read" ON "customer_project" AS PERMISSIVE FOR SELECT USING (false);`,
      ),
    );
  });

  it("refuses a link table whose policy names exceed the identifier limit", () => {
    const long = "LinkNameThatIsVeryLongIndeedForASelfReferencingLink";
    const result = compilePostgresRlsPolicies(
      ontology([link(long, "Customer", "Customer")]),
      { isProxy },
    );
    assert.equal(result.success, false);
    assert.equal(!result.success && result.error.code, "INVALID_IDENTIFIER");
  });

  const none = () => ontology([]);
  const linked = () => ontology([link("HAS", "Customer", "Project")]);
  const deploy = (
    before: Validated<OntologyDocument>,
    after: Validated<OntologyDocument>,
  ) => value(planOntologyDeploy(before, after, { isProxy, digest: sha256 }));
  const statements = [
    'ALTER TABLE "customer_project" ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE "customer_project" FORCE ROW LEVEL SECURITY;',
  ];

  it("adding a many-to-many link puts its rules in the change plan and in the deploy payload", () => {
    const report = value(planOntologyChange(none(), linked(), { isProxy }));
    assert.deepEqual(
      report.rls_policies.map((p) => [p.policy_name, p.kind]),
      [
        ["customer_project_role_read", "added"],
        ["customer_project_tenant_isolation", "added"],
      ],
    );
    const steps = deploy(none(), linked()).steps.filter(
      (step) => step.kind === "rls_policy",
    );
    assert.equal(steps.length, 2);
    for (const step of steps) {
      const lines = String(step.forward.target_sql).split("\n");
      assert.deepEqual(lines.slice(0, 2), statements);
      assert.ok(
        lines[2]!.startsWith(`CREATE POLICY "${step.forward.policy_name}"`),
      );
    }
  });

  it("removing it reverses them", () => {
    const report = value(planOntologyChange(linked(), none(), { isProxy }));
    assert.deepEqual(
      report.rls_policies.map((p) => p.kind),
      ["removed", "removed"],
    );
    const steps = deploy(linked(), none()).steps.filter(
      (step) => step.kind === "rls_policy",
    );
    assert.equal(steps.length, 2);
    for (const step of steps) {
      assert.equal(step.reverse.change_kind, "added");
      const lines = String(step.reverse.prior_sql).split("\n");
      assert.deepEqual(lines.slice(0, 2), statements);
      assert.ok(
        lines[2]!.startsWith(`CREATE POLICY "${step.forward.policy_name}"`),
      );
    }
  });

  it("serialises and re-reads a plan whose policy SQL is long", () => {
    const withEntities = (...names: string[]) =>
      decode({
        schema_version: "1.0",
        access: { roles: { clerk: ["general"] } },
        entities: names.map((name) => entity(name, "general")),
        links: [],
        kinetic_actions: [],
      });
    const plan = deploy(
      withEntities("Customer"),
      withEntities("Customer", "ProjectDeliveryMilestone"),
    );
    const text = value(serializeOntologyDeployPlan(plan, { isProxy }));
    value(serializeOntologyDeployPlan(JSON.parse(text), { isProxy }));
  });

  it("switches row security on for a new entity table in the deploy payload", () => {
    const before = decode({
      schema_version: "1.0",
      access: { roles: { clerk: ["general"] } },
      entities: [entity("Customer", "general")],
      links: [],
      kinetic_actions: [],
    });
    const after = decode({
      schema_version: "1.0",
      access: { roles: { clerk: ["general"] } },
      entities: [entity("Customer", "general"), entity("Order", "general")],
      links: [],
      kinetic_actions: [],
    });
    const step = deploy(before, after).steps.find(
      (s) => s.forward.policy_name === "order_tenant_isolation",
    );
    assert.ok(
      String(step?.forward.target_sql).startsWith(
        'ALTER TABLE "order" ENABLE ROW LEVEL SECURITY;\nALTER TABLE "order" FORCE ROW LEVEL SECURITY;\nCREATE POLICY ',
      ),
    );
  });

  it("reports a role change on either entity of a link", () => {
    const report = value(
      planOntologyChange(
        linked(),
        ontology([link("HAS", "Customer", "Project")], {
          owner: ["general", "restricted"],
          clerk: ["general", "restricted"],
        }),
        { isProxy },
      ),
    );
    assert.ok(
      report.rls_policies.some(
        (p) =>
          p.policy_name === "customer_project_role_read" &&
          p.kind === "modified",
      ),
    );
  });

  it("replaces the rules when a link is renamed and its table name is reused", () => {
    const renamed = ontology([link("OWNS", "Customer", "Project")]);
    const steps = deploy(linked(), renamed).steps;
    const kinds = steps.map((step) =>
      step.kind === "rls_policy"
        ? `rls ${String(step.forward.change_kind)}`
        : step.kind === "migration"
          ? String(step.forward.change_kind)
          : step.kind,
    );
    assert.deepEqual(
      kinds.filter((kind) => kind !== "mcp_tool"),
      [
        "rls removed",
        "rls removed",
        "drop_link",
        "add_link",
        "rls added",
        "rls added",
      ],
    );
  });

  it("follows a migration that adds a link table with its rules", () => {
    const plan = value(diffOntologyMigrations(none(), linked(), { isProxy }));
    const content = plan.files[0]!.content;
    const create = content.indexOf('CREATE TABLE "customer_project"');
    assert.ok(create >= 0);
    for (const statement of [
      ...statements,
      'CREATE POLICY "customer_project_tenant_isolation"',
      'CREATE POLICY "customer_project_role_read"',
    ]) {
      assert.ok(content.indexOf(statement) > create, statement);
    }
  });

  it("keeps link tables out of a proposal branch script", () => {
    const doc = decode({
      schema_version: "1.0",
      access: { roles: { owner: ["general"] } },
      entities: [entity("Customer", "general"), entity("Project", "general")],
      links: [link("HAS", "Customer", "Project")],
      kinetic_actions: [
        {
          name: "touch",
          bounded_context: "intake",
          target: "Project",
          allowed_roles: ["owner"],
          payload: { note: { type: "string" } },
          invariants: [],
        },
      ],
    });
    const branch = value(
      compileProposalBranch(doc, "p1", "touch", { isProxy }),
    );
    assert.ok(branch.rls_sql.includes('"branch_p1"."customer"'));
    assert.ok(!branch.rls_sql.includes("customer_project"));
  });
});
