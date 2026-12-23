import { describe, expect, it } from "vitest";

import { allTools } from "../../src/infrastructure/adapters/tools/registry.js";

/**
 * How each registered tool is authorised. A new tool fails this test until it
 * is listed, so that whether it writes is decided when it is added.
 */
const AUTHORISATION: Readonly<Record<string, string>> = {
  // Writes at once, under a Grant of mode `write` (`authoriseDirectWrite`).
  hexagen_initialize_feature_worktree: "grant",
  hexagen_submit_architectural_spec: "grant",
  hexagen_log_agent_remediation: "grant",
  // Stores a proposal under `.hexagen/proposals/`, under a Grant.
  hexagen_propose_patch: "grant",
  // Applies a pending mutation, under a Grant.
  hexagen_accept_transaction: "grant",
  // Records a transaction; accepting it takes a Grant.
  hexagen_scaffold_module: "accept",
  hexagen_add_dependency: "accept",
  hexagen_create_port: "accept",
  hexagen_create_adapter: "accept",
  hexagen_remove_port: "accept",
  hexagen_remove_adapter: "accept",
  hexagen_remove_dependency: "accept",
  hexagen_remove_context: "accept",
  hexagen_create_context: "accept",
  // Writes the manifest once it passes validation.
  hexagen_generate_manifest_pipeline: "validation",
  // Writes no file.
  hexagen_audit_boundaries: "read",
  hexagen_diff_manifest: "read",
  hexagen_get_transaction: "read",
  hexagen_list_transactions: "read",
  hexagen_reject_transaction: "read",
  hexagen_generate_topology: "read",
  hexagen_generate_adapters: "read",
};

describe("registered tools", () => {
  it("are each listed with how they are authorised", () => {
    expect(allTools.map((tool) => tool.name).sort()).toEqual(
      Object.keys(AUTHORISATION).sort(),
    );
  });

  it("require a grant in their schema when they write under one", () => {
    const granted = allTools.filter(
      (tool) => AUTHORISATION[tool.name] === "grant",
    );
    for (const tool of granted) {
      const schema = tool.inputSchema as {
        properties?: Record<string, unknown>;
        required?: string[];
      };
      expect(schema.properties, tool.name).toHaveProperty("grant");
      // Accepting states the requirement in its description.
      if (tool.name !== "hexagen_accept_transaction") {
        expect(schema.required, tool.name).toContain("grant");
      }
    }
  });
});
