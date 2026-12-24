import { describe, it } from "vitest";
import assert from "node:assert/strict";

import * as domain from "../../src/domain";
import {
  applyCommands,
  createBoundedContext,
  type ArchitectureCommand,
  type ChangeErrorCode,
} from "../../src/domain/architecture-change";
import { ProjectSpecSchema, type ProjectSpec } from "../../src/schema";

function context(id: string, name: string, fields: object = {}) {
  return {
    ...createBoundedContext(id, {
      uiFramework: "Remix",
      infrastructureTarget: "express",
    }),
    name,
    ...fields,
  };
}

function project(
  boundedContexts: ProjectSpec["boundedContexts"],
  fields: Partial<ProjectSpec> = {},
): ProjectSpec {
  return { ...ProjectSpecSchema.parse({}), boundedContexts, ...fields };
}

const mapping = (consumerContext: string, providerContext: string) => ({
  consumerContext,
  providerContext,
  integrationPattern: "acl" as const,
  communicationBoundary: "networked" as const,
});

const spec = project([context("c1", "orders"), context("c2", "billing")], {
  externalContexts: [{ id: "e1", name: "Ledger", relationshipType: "U" }],
  peerMappings: [mapping("c1", "c2")],
});

let sequence = 0;
const newId = () => `new-${++sequence}`;

function apply(commands: ArchitectureCommand[], from = spec) {
  const result = applyCommands(from, commands, newId);
  if (!result.success) assert.fail(result.error.message);
  return result.value;
}

function refused(
  commands: ArchitectureCommand[],
  code: ChangeErrorCode,
  from = spec,
  ids = newId,
) {
  const result = applyCommands(from, commands, ids);
  if (result.success) assert.fail(`expected ${code}`);
  assert.equal(result.error.code, code, result.error.message);
  return result.error;
}

const add = (name: string) => ({ type: "add_context" as const, name });
const drop = (context: string) => ({
  type: "remove_context" as const,
  context,
});
const item = (
  kind: "entity" | "value_object" | "domain_event",
  name: string,
  context = "orders",
) => ({ type: "add_item" as const, context, kind, name });
const external = (name: string) => ({
  type: "add_external_context" as const,
  name,
  relationshipType: "U" as const,
});
const relate = {
  type: "add_relation" as const,
  consumer: "billing",
  provider: "orders",
  integrationPattern: "acl" as const,
  communicationBoundary: "networked" as const,
};

describe("replacing every context", () => {
  it("keeps the project-wide choices in either order", () => {
    for (const uiFramework of ["Remix", ""] as const) {
      const one = project([context("c1", "old", { uiFramework })]);
      for (const commands of [
        [drop("old"), add("new")],
        [add("new"), drop("old")],
      ]) {
        const [added] = apply(commands, one).spec.boundedContexts;
        assert.equal(added.uiFramework, uiFramework);
        assert.equal(added.infrastructureTarget, "express");
      }
    }
  });
});

describe("adding beside remaining contexts", () => {
  it("takes their choices, not those of a removed one", () => {
    const two = project([
      context("c1", "orders"),
      context("c2", "billing", {
        uiFramework: "Angular",
        infrastructureTarget: "nestjs",
      }),
    ]);
    const added = apply([drop("orders"), add("shipping")], two).spec
      .boundedContexts[1];
    assert.equal(added.uiFramework, "Angular");
    assert.equal(added.infrastructureTarget, "nestjs");
  });
});

describe("external context names", () => {
  it("refuses blank names, control characters and path separators", () => {
    for (const name of [
      "  ",
      "\t",
      "a\0b",
      "a\nb",
      "a\u0085b",
      "a/b",
      "a\\b",
    ]) {
      refused([external(name)], "invalid_name");
    }
  });

  it("allows other scripts and symbols, and keeps stored names", () => {
    const stored = project([], {
      externalContexts: [{ id: "e1", name: "a/b", relationshipType: "U" }],
    });
    apply([external("支付"), external("C++"), external(" Bank ")], stored);
    apply([{ type: "remove_external_context", name: "a/b" }], stored);
  });
});

describe("summary", () => {
  const counts = (commands: ArchitectureCommand[], from = spec) =>
    apply(commands, from).summary.counts;

  it("counts the net difference between the projects", () => {
    const relation = { consumer: "billing", provider: "orders" };
    assert.deepEqual(
      counts([
        add("shipping"),
        drop("shipping"),
        relate,
        { type: "remove_relation", ...relation },
      ]),
      {
        commands: 4,
        contextsBefore: 2,
        contextsAfter: 2,
        contextsRemoved: 0,
        relationsRemoved: 0,
      },
    );
    const stored = { consumer: "orders", provider: "billing" };
    const replaced = counts([
      { type: "remove_relation", ...stored },
      { ...relate, ...stored },
    ]);
    assert.equal(replaced.relationsRemoved, 0);
  });

  it("counts a context removed beside one added", () => {
    assert.deepEqual(counts([drop("billing"), add("shipping")]), {
      commands: 2,
      contextsBefore: 2,
      contextsAfter: 2,
      contextsRemoved: 1,
      relationsRemoved: 1,
    });
    assert.equal(counts([add("shipping")]).contextsAfter, 3);
  });

  it("reports each port and external context change", () => {
    const port = { context: "orders", port: "cli-command" as const };
    const { summary } = apply([
      { type: "add_port", ...port },
      { type: "remove_port", ...port },
      { type: "remove_external_context", name: "Ledger" },
    ]);
    assert.deepEqual(summary.changes, [
      {
        type: "add_port",
        target: "orders",
        before: null,
        after: "cli-command",
      },
      {
        type: "remove_port",
        target: "orders",
        before: "cli-command",
        after: null,
      },
      {
        type: "remove_external_context",
        target: "Ledger",
        before: "U",
        after: null,
      },
    ]);
  });

  it("counts the stored copies of an outbound port", () => {
    const stored = project([
      context("c1", "orders", {
        portConfiguration: {
          inboundPorts: [],
          outboundPorts: ["document-db", "document-db"],
        },
      }),
    ]);
    const { summary } = apply(
      [{ type: "remove_port", context: "orders", port: "document-db" }],
      stored,
    );
    assert.equal(summary.changes[0].copies, 2);
  });

  it("says how many stored copies a removal took", () => {
    const twice = project([
      context("c1", "orders", {
        coreDomainEntities: ["Order", "Line", "Order"],
        portConfiguration: {
          inboundPorts: ["cli-command", "cli-command"],
          outboundPorts: [],
        },
      }),
    ]);
    const entity = {
      context: "orders",
      kind: "entity" as const,
      name: "Order",
    };
    const { summary } = apply(
      [
        { type: "remove_item", ...entity },
        { type: "remove_port", context: "orders", port: "cli-command" },
        { type: "remove_item", ...entity, name: "Line" },
      ],
      twice,
    );
    assert.deepEqual(
      summary.changes.map((c) => c.copies),
      [2, 2, undefined],
    );
  });

  it("counts relation pairs by direction", () => {
    const turned = counts([
      { type: "remove_relation", consumer: "orders", provider: "billing" },
      relate,
    ]);
    assert.equal(turned.relationsRemoved, 1);
  });

  it("counts a pair stored twice once", () => {
    const stored = { ...spec, peerMappings: [...spec.peerMappings] };
    stored.peerMappings.push(mapping("c1", "c2"));
    assert.equal(counts([drop("billing")], stored).relationsRemoved, 1);
  });

  it("counts every context dropped, also when others replace it", () => {
    const { summary } = apply([
      drop("orders"),
      drop("billing"),
      add("shipping"),
      add("catalog"),
    ]);
    assert.equal(summary.counts.contextsRemoved, 2);
    assert.equal(summary.removesManyContexts, true);
  });

  it("is not built by callers of the package", () => {
    assert.equal("summarizeChanges" in domain, false);
  });
});

describe("generated names", () => {
  it("keeps index for value objects, not for entities", () => {
    apply([item("value_object", "index")]);
    refused([item("entity", "Index")], "invalid_name");
  });

  const entity = (name: string) => item("entity", name);
  const port = (
    type: "add_port" | "remove_port",
    value: "rest-controller" | "relational-db",
  ) => ({ type, context: "orders", port: value });
  const orders = (fields: object, workspaceTemplate = "modular-monolith") =>
    project([context("c1", "orders", fields), context("c2", "billing")], {
      governance: { ...spec.governance, workspaceTemplate } as never,
    });
  const ports = (inboundPorts: string[], outboundPorts: string[] = []) => ({
    portConfiguration: { inboundPorts, outboundPorts },
  });

  it("refuses an item that repeats an export of its context", () => {
    const stored = orders({
      ...ports(["rest-controller"], ["relational-db"]),
      persistenceAdapter: "Prisma",
      messagingAdapter: "BullMQ",
      useCases: ["create order"],
    });
    for (const name of [
      "RestControllerPort",
      "rest-controller-port",
      "RelationalDbPort",
      "PrismaAdapter",
      "BullMQAdapter",
      "CreateOrderUseCase",
    ]) {
      for (const kind of ["entity", "value_object"] as const) {
        refused([item(kind, name)], "invalid_name", stored);
      }
      apply([item("domain_event", name)], stored);
      apply([item("entity", name, "billing")], stored);
    }
  });

  it("compares exports with their case", () => {
    const stored = orders({
      ...ports(["rest-controller"]),
      persistenceAdapter: "Prisma",
    });
    apply([entity("restcontrollerport")], stored);
    apply([entity("Prismaadapter")], stored);
    apply(
      [port("add_port", "rest-controller")],
      orders({ valueObjects: ["restcontrollerport"] }),
    );
  });

  it("accepts a port name the context does not export", () => {
    apply([entity("RestControllerPort")]);
    apply(
      [port("remove_port", "rest-controller"), entity("RestControllerPort")],
      orders(ports(["rest-controller"])),
    );
    apply(
      [
        {
          type: "remove_item",
          context: "orders",
          kind: "value_object",
          name: "CliCommandPort",
        },
        entity("CliCommandPort"),
      ],
      orders({ valueObjects: ["CliCommandPort"] }),
    );
    apply(
      [entity("RelationalDbAdapter")],
      orders(ports([], ["relational-db"])),
    );
  });

  it("refuses a port that would repeat a stored item", () => {
    for (const field of ["coreDomainEntities", "valueObjects"]) {
      refused(
        [port("add_port", "rest-controller")],
        "name_exists",
        orders({ [field]: ["RestControllerPort"] }),
      );
    }
  });

  it("does not check the names a relation's transport adds", () => {
    const names = [
      "CliCommandPort",
      "RestControllerPort",
      "RestControllerAdapter",
      "ExternalServiceClientPort",
      "MessagePublisherPort",
      "EventListenerAdapter",
    ];
    const reverse = { ...relate, consumer: "orders", provider: "billing" };
    for (const template of ["strict-enterprise", "micro-frontend"]) {
      const stored = orders({ valueObjects: names }, template);
      apply([relate], stored);
      apply([reverse], stored);
    }
  });

  it("refuses context names that give one shared file", () => {
    for (const [first, second] of [
      ["a-bc", "abc"],
      ["order-2", "order2"],
      ["2x", "context2x"],
    ]) {
      refused([add(first), add(second)], "name_exists");
      refused([add(second), add(first)], "name_exists");
      refused(
        [
          add(second),
          { type: "rename_context", context: "billing", to: first },
        ],
        "name_exists",
      );
    }
    refused([add("context")], "name_exists", project([context("c1", "支付")]));
    apply([{ type: "rename_context", context: "billing", to: "bill-ing" }]);
  });

  it("compares domain events as their contract files are named", () => {
    const event = (name: string) => item("domain_event", name);
    refused([event("2fa"), event("Context2fa")], "name_exists");
    refused([event("order-paid"), event("OrderPaid")], "name_exists");
    apply([event("2fa"), event("Stub2fa")]);
    const stored = project([
      context("c1", "orders", { domainEvents: ["支付"] }),
    ]);
    apply([event("Stub")], stored);
  });
});

describe("lists a stored project omits", () => {
  const bare = {
    boundedContexts: [context("c1", "orders"), context("c2", "billing")],
  } as ProjectSpec;

  it("stay omitted unless a command adds to them", () => {
    const { spec: next } = apply([drop("billing"), add("shipping")], bare);
    assert.equal("externalContexts" in next, false);
    assert.equal("peerMappings" in next, false);
  });

  it("are written by the command that adds to them", () => {
    const withExternal = apply([external("Bank")], bare).spec;
    assert.equal(withExternal.externalContexts.length, 1);
    assert.equal("peerMappings" in withExternal, false);
    const related = apply([relate], bare).spec;
    assert.equal(related.peerMappings.length, 1);
    assert.equal("externalContexts" in related, false);
  });
});

describe("new ids", () => {
  it("are checked for an external context", () => {
    refused([external("Bank")], "invalid_id", spec, () => "c1");
  });

  it("may not be an end of a relation whose context is gone", () => {
    for (const dangling of [mapping("gone", "c1"), mapping("c1", "gone")]) {
      const stored = project(spec.boundedContexts, {
        peerMappings: [dangling],
      });
      refused([add("shipping")], "invalid_id", stored, () => "gone");
    }
  });
});

describe("the edited project", () => {
  it("is checked against the project schema", () => {
    const error = refused(
      [add("shipping")],
      "invalid_project",
      spec,
      () => 7 as unknown as string,
    );
    assert.equal(error.commandIndex, undefined);
  });
});
