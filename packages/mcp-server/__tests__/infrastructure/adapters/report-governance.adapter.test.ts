import { describe, expect, it } from "vitest";

import { ReportGovernanceAdapter } from "../../../src/infrastructure/adapters/report-governance.adapter.js";

describe("ReportGovernanceAdapter with an id in the wrong format", () => {
  const adapter = new ReportGovernanceAdapter("/nonexistent");

  it("returns a failed spec result with the text given", async () => {
    const result = await adapter.submitArchitecturalSpec({
      featureId: "../x",
      specContent: "text",
    });
    expect(result.success).toBe(false);
    expect(result.featureId).toBe("../x");
  });

  it("returns a failed remediation result with the text given", async () => {
    const result = await adapter.logAgentRemediation({
      featureId: "a/b",
      agentId: "agent",
      remediationContent: "text",
    });
    expect(result.logged).toBe(false);
    expect(result.featureId).toBe("a/b");
  });
});
