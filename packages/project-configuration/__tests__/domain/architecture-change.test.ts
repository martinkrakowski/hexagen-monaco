import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  applyCommands,
  createBoundedContext,
  type ArchitectureCommand,
  type ChangeErrorCode,
} from "../../src/domain/architecture-change";
import { ProjectSpecSchema, type ProjectSpec } from "../../src/schema";

function context(id: string, name: string) {
  return {
    ...createBoundedContext(id, {
      uiFramework: "Remix",
      infrastructureTarget: "express",
    }),
    name,
  };
}

const spec: ProjectSpec = ProjectSpecSchema.parse({
  boundedContexts: [
    {
      ...context("c1", "Order Intake"),
      coreDomainEntities: ["Order"],
      portConfiguration: { inboundPorts: ["cli-command"] },
    },
    context("c2", "billing"),
    context("c3", "catalog"),
  ],
  externalContexts: [{ id: "e1", name: "Ledger", relationshipType: "U" }],
  peerMappings: [
    {
      consumerContext: "c1",
      providerContext: "c2",
      integrationPattern: "acl",
      communicationBoundary: "networked",
    },
  ],
});

let sequence = 0;
const newId = () => `new-${++sequence}`;

function apply(commands: ArchitectureCommand[], from = spec) {
  const result = applyCommands(from, commands, newId);
  if (!result.success) assert.fail(result.error.message);
  return result.value;
}

function refused(
  commands: unknown,
  code: ChangeErrorCode,
  from: ProjectSpec = spec,
) {
  const result = applyCommands(from, commands as ArchitectureCommand[], newId);
  if (result.success) assert.fail(`expected ${code}`);
  assert.equal(result.error.code, code);
  return result.error;
}

const relation = (consumer: string, provider: string) => ({
  consumer,
  provider,
  integrationPattern: "open-host" as const,
  communicationBoundary: "in-process" as const,
});

describe("applyCommands: commands", () => {
  it("add_context copies the current app selection and uses newId", () => {
    const { spec: next, summary } = apply([
      { type: "add_context", name: "shipping", description: "Parcels" },
    ]);
    const added = next.boundedContexts[3];
    assert.match(added.id, /^new-\d+$/);
    assert.equal(added.name, "shipping");
    assert.equal(added.description, "Parcels");
    assert.equal(added.uiFramework, "Remix");
    assert.equal(added.infrastructureTarget, "express");
    assert.deepEqual(summary.changes, [
      {
        type: "add_context",
        target: "shipping",
        before: null,
        after: "shipping",
      },
    ]);
  });

  it("add_context to an empty project uses the preset", () => {
    const empty = ProjectSpecSchema.parse({});
    const [added] = apply([{ type: "add_context", name: "first" }], empty).spec
      .boundedContexts;
    assert.equal(added.uiFramework, "Next.js");
    assert.equal(added.infrastructureTarget, "nitro");
  });

  it("rename_context keeps the id, so relations still hold", () => {
    const { spec: next, summary } = apply([
      { type: "rename_context", context: "Order Intake", to: "order-intake" },
    ]);
    assert.equal(next.boundedContexts[0].name, "order-intake");
    assert.equal(next.boundedContexts[0].id, "c1");
    assert.deepEqual(next.peerMappings, spec.peerMappings);
    assert.equal(summary.changes[0].before, "Order Intake");
    assert.equal(summary.changes[0].after, "order-intake");
  });

  it("describe_context", () => {
    const { spec: next, summary } = apply([
      { type: "describe_context", context: "billing", description: "Money" },
    ]);
    assert.equal(next.boundedContexts[1].description, "Money");
    for (const i of [0, 2]) {
      assert.deepEqual(next.boundedContexts[i], spec.boundedContexts[i]);
    }
    assert.equal(summary.changes[0].before, "");
    assert.equal(summary.changes[0].after, "Money");
  });

  it("remove_context drops the relations touching it and reports them", () => {
    const { spec: next, summary } = apply([
      { type: "add_relation", ...relation("catalog", "billing") },
      { type: "remove_context", context: "billing" },
    ]);
    assert.deepEqual(
      next.boundedContexts.map((c) => c.name),
      ["Order Intake", "catalog"],
    );
    assert.deepEqual(next.peerMappings, []);
    assert.deepEqual(
      summary.changes[1].removedRelations?.map(
        (m) => `${m.consumerContext}>${m.providerContext}`,
      ),
      ["Order Intake>billing", "catalog>billing"],
    );
    assert.equal(summary.counts.relationsRemoved, 2);
    assert.equal(summary.counts.contextsRemoved, 1);
    assert.equal(summary.removesManyContexts, false);
  });

  it("flags a proposal that removes more than half of the contexts", () => {
    const { summary } = apply([
      { type: "remove_context", context: "billing" },
      { type: "remove_context", context: "catalog" },
    ]);
    assert.equal(summary.removesManyContexts, true);
  });

  it("add_item and remove_item for each kind", () => {
    for (const [kind, field] of [
      ["entity", "coreDomainEntities"],
      ["value_object", "valueObjects"],
      ["domain_event", "domainEvents"],
    ] as const) {
      const item = { context: "billing", kind, name: "Invoice" };
      const added = apply([{ type: "add_item", ...item }]).spec;
      assert.deepEqual(added.boundedContexts[1][field], ["Invoice"]);
      const removed = apply([{ type: "remove_item", ...item }], added);
      assert.deepEqual(removed.spec.boundedContexts[1][field], []);
      assert.equal(removed.summary.changes[0].before, "Invoice");
      const two = apply(
        [{ type: "add_item", ...item, name: "Receipt" }],
        added,
      ).spec;
      const one = apply([{ type: "remove_item", ...item }], two).spec;
      assert.deepEqual(one.boundedContexts[1][field], ["Receipt"]);
    }
  });

  it("add_port and remove_port put each value on its own side", () => {
    const { spec: next } = apply([
      { type: "add_port", context: "billing", port: "event-listener" },
      { type: "add_port", context: "billing", port: "document-db" },
      { type: "remove_port", context: "Order Intake", port: "cli-command" },
    ]);
    assert.deepEqual(next.boundedContexts[1].portConfiguration, {
      inboundPorts: ["event-listener"],
      outboundPorts: ["document-db"],
    });
    assert.deepEqual(
      next.boundedContexts[0].portConfiguration.inboundPorts,
      [],
    );
  });

  it("remove_port keeps the other values of that side", () => {
    const { spec: next } = apply([
      { type: "add_port", context: "Order Intake", port: "event-listener" },
      { type: "remove_port", context: "Order Intake", port: "cli-command" },
    ]);
    assert.deepEqual(next.boundedContexts[0].portConfiguration.inboundPorts, [
      "event-listener",
    ]);
  });

  it("add_relation stores the pattern and boundary it is given", () => {
    const { spec: next } = apply([
      { type: "add_relation", ...relation("catalog", "billing") },
    ]);
    assert.deepEqual(next.peerMappings[1], {
      consumerContext: "c3",
      providerContext: "c2",
      integrationPattern: "open-host",
      communicationBoundary: "in-process",
    });
  });

  it("accepts 40 commands, 64-character names and 500 of description", () => {
    const names = Array.from({ length: 40 }, (_, i) => `c${i}`.padEnd(64, "x"));
    apply(names.map((name) => ({ type: "add_context", name })));
    const description = "d".repeat(500);
    apply([{ type: "describe_context", context: "billing", description }]);
  });

  it("keeps a longer stored name addressable", () => {
    const long = "L".repeat(80);
    const stored = {
      ...spec,
      boundedContexts: [context("c9", long)],
      peerMappings: [],
    };
    apply([{ type: "rename_context", context: long, to: "short" }], stored);
  });

  it("does not take a removal of exactly half as most", () => {
    const two = { ...spec, boundedContexts: spec.boundedContexts.slice(1) };
    const { summary } = apply(
      [{ type: "remove_context", context: "billing" }],
      { ...two, peerMappings: [] },
    );
    assert.equal(summary.removesManyContexts, false);
  });

  it("does not take names in other scripts for one another", () => {
    const external = (name: string) => ({
      type: "add_external_context" as const,
      name,
      relationshipType: "U" as const,
    });
    apply(["C++", "C#", "支付", "仓库", "App"].map(external));
    const item = { context: "billing", kind: "entity" as const };
    const stored = {
      ...spec,
      boundedContexts: [
        { ...context("c2", "billing"), coreDomainEntities: ["名前", "支付"] },
        context("c4", "支付"),
      ],
      peerMappings: [],
    };
    apply(
      [
        { type: "add_item", ...item, name: "App" },
        { type: "add_item", ...item, name: "Order" },
        { type: "add_context", name: "app" },
      ],
      stored,
    );
  });

  it("add_relation and remove_relation, also for a context just added", () => {
    const { spec: next } = apply([
      { type: "add_context", name: "shipping" },
      { type: "add_relation", ...relation("shipping", "billing") },
      {
        type: "remove_relation",
        consumer: "Order Intake",
        provider: "billing",
      },
    ]);
    assert.equal(next.peerMappings.length, 1);
    assert.equal(
      next.peerMappings[0].consumerContext,
      next.boundedContexts[3].id,
    );
    assert.equal(next.peerMappings[0].providerContext, "c2");
  });

  it("remove_relation takes every copy of a stored pair", () => {
    const twice = {
      ...spec,
      peerMappings: [...spec.peerMappings, ...spec.peerMappings],
    };
    const { spec: next, summary } = apply(
      [
        {
          type: "remove_relation",
          consumer: "Order Intake",
          provider: "billing",
        },
      ],
      twice,
    );
    assert.deepEqual(next.peerMappings, []);
    assert.equal(summary.counts.relationsRemoved, 2);
  });

  it("add_external_context and remove_external_context", () => {
    const { spec: next } = apply([
      {
        type: "add_external_context",
        name: "Mailer",
        relationshipType: "ACL",
        isEventDriven: true,
      },
      { type: "remove_external_context", name: "Ledger" },
    ]);
    assert.deepEqual(
      next.externalContexts.map((c) => [c.name, c.isEventDriven]),
      [["Mailer", true]],
    );
  });
});

describe("applyCommands: refusals", () => {
  const add = (name: string) => [{ type: "add_context", name }];

  it("an empty list, too many commands, unknown keys, long text", () => {
    refused([], "invalid_proposal");
    refused(
      Array.from({ length: 41 }, (_, i) => add(`c-${i}`)[0]),
      "invalid_proposal",
    );
    const unknownKey = [{ type: "add_context", name: "a", force: true }];
    assert.equal(refused(unknownKey, "invalid_proposal").commandIndex, 0);
    refused([{ type: "drop_all" }], "invalid_proposal");
    refused(add("a".repeat(65)), "invalid_proposal");
    refused(
      [
        {
          type: "describe_context",
          context: "billing",
          description: "a".repeat(501),
        },
      ],
      "invalid_proposal",
    );
  });

  it("an unknown context, including as the end of a relation", () => {
    refused([{ type: "remove_context", context: "nope" }], "unknown_context");
    refused(
      [{ type: "add_relation", ...relation("billing", "nope") }],
      "unknown_context",
    );
  });

  it("a name that two contexts share", () => {
    const twice = {
      ...spec,
      boundedContexts: [context("c1", "a"), context("c2", "a")],
    };
    refused(
      [{ type: "remove_context", context: "a" }],
      "ambiguous_context",
      twice,
    );
  });

  it("a name that exists, compared as a folder name", () => {
    refused(add("order-intake"), "name_exists");
    refused(
      [{ type: "rename_context", context: "catalog", to: "billing" }],
      "name_exists",
    );
    refused(
      [{ type: "rename_context", context: "catalog", to: "catalog" }],
      "name_exists",
    );
    refused(
      [
        {
          type: "add_item",
          context: "Order Intake",
          kind: "entity",
          name: "order",
        },
      ],
      "name_exists",
    );
    refused(
      [{ type: "add_port", context: "Order Intake", port: "cli-command" }],
      "name_exists",
    );
    refused(
      [{ type: "add_relation", ...relation("Order Intake", "billing") }],
      "name_exists",
    );
    refused(
      [{ type: "add_external_context", name: "ledger", relationshipType: "D" }],
      "name_exists",
    );
  });

  it("names unfit for a package or a file", () => {
    for (const name of [
      "User Service",
      "a/b",
      "..",
      ".env",
      "A",
      "-a",
      "a_b",
    ]) {
      refused(add(name), "invalid_name");
    }
    refused(
      [{ type: "rename_context", context: "catalog", to: "Catalog 2" }],
      "invalid_name",
    );
    refused(
      [{ type: "add_item", context: "billing", kind: "entity", name: "../x" }],
      "invalid_name",
    );
  });

  it("an external context name stored twice", () => {
    const twice = {
      ...spec,
      externalContexts: [...spec.externalContexts, ...spec.externalContexts],
    };
    refused(
      [{ type: "remove_external_context", name: "Ledger" }],
      "ambiguous_context",
      twice,
    );
  });

  it("an item that would share a generated file or export", () => {
    const item = (kind: string, name: string) => ({
      type: "add_item",
      context: "billing",
      kind,
      name,
    });
    const clashes = [
      ["entity", "OrderLine", "entity", "order-line"],
      ["entity", "Invoice", "value_object", "Invoice"],
      ["value_object", "2fa", "entity", "Stub2fa"],
      ["domain_event", "Paid", "domain_event", "paid"],
    ];
    for (const [kind, name, otherKind, other] of clashes) {
      refused([item(kind, name), item(otherKind, other)], "name_exists");
    }
    for (const [stored, name] of [
      ["Café", "Caf"],
      ["Größe", "Gr-E"],
      ["支付", "Stub"],
    ]) {
      const kept = { ...context("c2", "billing"), valueObjects: [stored] };
      const from = { ...spec, boundedContexts: [kept], peerMappings: [] };
      refused([item("entity", name)], "name_exists", from);
    }
    refused([item("entity", "Index")], "invalid_name");
    refused([item("value_object", "index")], "invalid_name");
  });

  it("a name the generator gives another meaning", () => {
    const reserved =
      "web api constructor constructor- dist coverage test-results playwright-report blob-report shared my-shared";
    for (const name of reserved.split(" ")) {
      refused(add(name), "invalid_name");
      refused(
        [{ type: "rename_context", context: "catalog", to: name }],
        "invalid_name",
      );
    }
    refused(add("web-billing"), "name_exists");
    refused([...add("web-x"), ...add("x")], "name_exists");
  });

  it("an in-process relation under a strict template", () => {
    for (const workspaceTemplate of [
      "strict-enterprise",
      "micro-frontend",
    ] as const) {
      const strict = {
        ...spec,
        governance: { ...spec.governance, workspaceTemplate },
      };
      const command = {
        type: "add_relation" as const,
        ...relation("catalog", "billing"),
      };
      refused([command], "forbidden_relation", strict);
      apply([{ ...command, communicationBoundary: "networked" }], strict);
    }
  });

  it("a stored project that is malformed", () => {
    for (const broken of [
      null,
      { boundedContexts: {} },
      { boundedContexts: [null] },
      { peerMappings: [null] },
    ]) {
      refused(add("shipping"), "invalid_project", broken as never);
    }
    // A list left to its default is not malformed.
    apply([{ type: "add_context", name: "shipping" }], {} as never);
  });

  it("a context whose id another context shares", () => {
    const twice = {
      ...spec,
      boundedContexts: [context("c1", "a"), context("c1", "b")],
    };
    refused(
      [{ type: "remove_context", context: "a" }],
      "ambiguous_context",
      twice,
    );
  });

  it("a new id that is empty or already used", () => {
    for (const id of ["", "c1", "e1"]) {
      const result = applyCommands(
        spec,
        [{ type: "add_context", name: "shipping" }],
        () => id,
      );
      assert.equal(!result.success && result.error.code, "invalid_id");
    }
    // Also an id freed or handed out earlier in the same proposal.
    for (const commands of [
      [
        { type: "remove_context", context: "catalog" },
        ...add("shipping"),
      ] as ArchitectureCommand[],
      [...add("one"), ...add("two")] as ArchitectureCommand[],
    ]) {
      const result = applyCommands(spec, commands, () =>
        commands[0].type === "remove_context" ? "c3" : "same",
      );
      assert.equal(!result.success && result.error.code, "invalid_id");
    }
  });

  it("a relation to itself", () => {
    refused(
      [{ type: "add_relation", ...relation("billing", "billing") }],
      "self_relation",
    );
  });

  it("removal of something absent", () => {
    for (const command of [
      { type: "remove_item", context: "billing", kind: "entity", name: "x" },
      { type: "remove_port", context: "billing", port: "document-db" },
      { type: "remove_relation", consumer: "billing", provider: "catalog" },
      { type: "remove_external_context", name: "nope" },
    ]) {
      refused([command], "not_found");
    }
  });

  it("a result that does not pass the project schema", () => {
    const broken = {
      ...spec,
      governance: { ...spec.governance, workspaceName: "" },
    };
    refused(add("shipping"), "invalid_project", broken);
  });

  it("names the failing command and returns no project", () => {
    const result = applyCommands(
      spec,
      [
        { type: "add_context", name: "shipping" },
        { type: "remove_context", context: "nope" },
      ],
      newId,
    );
    assert.equal(result.success, false);
    assert.equal("value" in result, false);
    assert.equal(!result.success && result.error.commandIndex, 1);
  });
});
