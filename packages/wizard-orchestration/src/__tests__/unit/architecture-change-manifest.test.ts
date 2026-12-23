import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  applyCommands,
  ManifestSchema,
  projectConfigSchema,
  type ArchitectureCommand,
  type ProjectSpec,
} from "@hexagen/project-configuration";

import { wizardToManifest } from "../../application/wizard-to-manifest";

const relate: ArchitectureCommand = {
  type: "add_relation",
  consumer: "orders",
  provider: "billing",
  integrationPattern: "acl",
  communicationBoundary: "networked",
};

/** Each proposal applies to the result of the one before it. */
const PROPOSALS: ArchitectureCommand[][] = [
  [
    { type: "add_context", name: "orders", description: "Intake" },
    { type: "add_context", name: "billing" },
    relate,
    { type: "add_item", context: "orders", kind: "entity", name: "Order" },
    { type: "add_item", context: "orders", kind: "value_object", name: "Sku" },
    {
      type: "add_item",
      context: "billing",
      kind: "domain_event",
      name: "Paid",
    },
    { type: "add_port", context: "orders", port: "rest-controller" },
    { type: "add_port", context: "billing", port: "relational-db" },
    { type: "add_external_context", name: "Bank", relationshipType: "U" },
  ],
  [
    { type: "rename_context", context: "billing", to: "invoicing" },
    { type: "describe_context", context: "invoicing", description: "Money" },
    { type: "remove_item", context: "orders", kind: "entity", name: "Order" },
    { type: "remove_port", context: "orders", port: "rest-controller" },
    { type: "remove_relation", consumer: "orders", provider: "invoicing" },
    { type: "remove_external_context", name: "Bank" },
  ],
  [{ type: "remove_context", context: "orders" }],
  [{ type: "remove_context", context: "invoicing" }],
];

describe("manifest built from an edited project", () => {
  for (const workspaceTemplate of [
    "modular-monolith",
    "strict-enterprise",
    "micro-frontend",
  ] as const) {
    it(workspaceTemplate, () => {
      const parsed = projectConfigSchema.parse({});
      let spec: ProjectSpec = {
        ...parsed,
        governance: { ...parsed.governance, workspaceTemplate },
      };
      let ids = 0;
      for (const proposal of PROPOSALS) {
        const result = applyCommands(spec, proposal, () => `id-${++ids}`);
        if (!result.success) assert.fail(result.error.message);
        spec = result.value.spec;
        const manifest = wizardToManifest(spec);
        const checked = ManifestSchema.safeParse(manifest);
        assert.ok(checked.success, JSON.stringify(checked.error?.issues));
        const names = (manifest.bounded_contexts as { name: string }[]).map(
          (c) => c.name,
        );
        assert.deepEqual(
          names.filter((n) => n !== "shared"),
          spec.boundedContexts.map((c) => c.name),
        );
      }
    });
  }
});
