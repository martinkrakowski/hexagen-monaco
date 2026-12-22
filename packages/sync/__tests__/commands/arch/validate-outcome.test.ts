import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  classifyLintRun,
  linterNotFoundOutcome,
  missingRootLines,
  noManifestOutcome,
  parseLintJsonLine,
  toArchValidateJson,
  type ArchValidateOutcome,
} from "../../../src/commands/arch/validate-outcome.js";

function assertCouldNotRun(
  outcome: ArchValidateOutcome,
  reasonSubstring?: string,
): void {
  assert.equal(outcome.status, "could-not-run");
  assert.equal(outcome.exitCode, 2);
  assert.equal(outcome.counts, null);
  if (reasonSubstring !== undefined) {
    assert.ok(outcome.reason?.includes(reasonSubstring));
  }
}

function lintLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    fresh: [],
    baselined: [],
    stale: [],
    expired: [],
    introduced: [],
    baselineGrowth: [],
    filesScanned: 12,
    ...overrides,
  });
}

describe("parseLintJsonLine", () => {
  it("returns null for a malformed JSON line", () => {
    assert.equal(parseLintJsonLine("{not json"), null);
  });

  it("returns null for a line missing fresh", () => {
    const line = lintLine();
    const withoutFresh = line.replace('"fresh":[],', "");
    assert.equal(parseLintJsonLine(withoutFresh), null);
  });
});

describe("classifyLintRun", () => {
  it("exit 0 with a valid line and json true: compliant, with the counts", () => {
    const stdout = lintLine({
      fresh: ["a", "b"],
      expired: ["c"],
      baselineGrowth: [],
      filesScanned: 7,
    });
    const outcome = classifyLintRun(0, stdout, true);
    assert.equal(outcome.status, "compliant");
    assert.equal(outcome.exitCode, 0);
    assert.deepEqual(outcome.counts, {
      fresh: 2,
      expired: 1,
      baselineGrowth: 0,
      filesScanned: 7,
    });
    assert.equal(outcome.reason, null);
  });

  it("exit 0 with json true and empty stdout: could-not-run, exitCode 2", () => {
    assertCouldNotRun(classifyLintRun(0, "", true));
  });

  it("exit 0 with json false: compliant, counts null", () => {
    const outcome = classifyLintRun(0, "", false);
    assert.equal(outcome.status, "compliant");
    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.counts, null);
  });

  it("exit 1 with a line holding two fresh entries: violations, fresh 2", () => {
    const stdout = lintLine({ fresh: ["a", "b"] });
    const outcome = classifyLintRun(1, stdout, true);
    assert.equal(outcome.status, "violations");
    assert.equal(outcome.exitCode, 1);
    assert.equal(outcome.counts?.fresh, 2);
  });

  it("exit 1 with no line: could-not-run, exitCode 2", () => {
    assertCouldNotRun(
      classifyLintRun(1, "", true),
      "exited 1 but printed no readable JSON line",
    );
  });

  it("exit 1 with an unparseable line: could-not-run, exitCode 2", () => {
    assertCouldNotRun(classifyLintRun(1, "{not json\n", true));
  });

  it("exit 2: could-not-run, the reason contains 'exited 2'", () => {
    assertCouldNotRun(classifyLintRun(2, "", true), "exited 2");
  });

  it("exit null: could-not-run, the reason mentions the timeout", () => {
    assertCouldNotRun(classifyLintRun(null, "", true), "timeout");
  });

  it("exit 0 where stdout has log lines before the JSON line: the last { line is used", () => {
    const stdout = [
      "log line one",
      "log line two",
      lintLine({ fresh: ["first"] }),
      "trailing log",
      lintLine({ fresh: ["a", "b", "c"], filesScanned: 9 }),
    ].join("\n");
    const outcome = classifyLintRun(0, stdout, true);
    assert.equal(outcome.status, "compliant");
    assert.equal(outcome.counts?.fresh, 3);
    assert.equal(outcome.counts?.filesScanned, 9);
  });
});

describe("linterNotFoundOutcome", () => {
  it("has exitCode 2", () => {
    assertCouldNotRun(linterNotFoundOutcome(), "not found");
  });
});

describe("noManifestOutcome", () => {
  it("is could-not-run, exitCode 2, and names the cwd it searched from", () => {
    const outcome = noManifestOutcome("/some/cwd");
    assertCouldNotRun(outcome);
    assert.equal(
      outcome.reason,
      "no .architecture/manifest.yaml found from /some/cwd",
    );
  });
});

describe("toArchValidateJson", () => {
  it("parses back to exactly the 12 keys in the documented order", () => {
    const outcome = classifyLintRun(0, lintLine(), true);
    const json = toArchValidateJson(outcome);
    const parsed = JSON.parse(json) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed), [
      "schemaVersion",
      "command",
      "status",
      "exitCode",
      "fresh",
      "expired",
      "baselineGrowth",
      "filesScanned",
      "reason",
      "baseCompared",
      "assumptions",
      "rulesLoosened",
    ]);
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.command, "arch validate");
    assert.equal(parsed.status, "compliant");
    assert.equal(parsed.exitCode, 0);
    assert.equal(parsed.reason, null);
  });
});

describe("assumptions pass-through", () => {
  const assumptions = {
    summary: "0 baseline entries accepted, base ref not compared",
    baseRef: { compared: false, ref: null },
    moduleRootsMissing: [{ module: "orders", root: "packages/orders" }],
  };
  const jsonOf = (exit: number, line: string) =>
    JSON.parse(toArchValidateJson(classifyLintRun(exit, line, true))) as Record<
      string,
      unknown
    >;

  it("says the base was not compared next to a baselineGrowth of 0", () => {
    const json = jsonOf(0, lintLine({ assumptions }));
    assert.equal(json.baselineGrowth, 0);
    assert.equal(json.baseCompared, false);
    assert.deepEqual(json.assumptions, assumptions);
  });

  it("reports baseCompared true when the linter compared a base", () => {
    const line = lintLine({
      assumptions: { baseRef: { compared: true, ref: "origin/main" } },
    });
    assert.equal(jsonOf(1, line).baseCompared, true);
  });

  it("is null, not false, for a linter that predates the key", () => {
    const json = jsonOf(0, lintLine());
    assert.equal(json.baseCompared, null);
    assert.equal(json.assumptions, null);
  });

  it("names a module whose root was not found, and tolerates odd entries", () => {
    assert.deepEqual(
      missingRootLines(classifyLintRun(0, lintLine({ assumptions }), true)),
      [
        "Module 'orders' was not evaluated: root directory not found at packages/orders",
      ],
    );
    const odd = lintLine({
      assumptions: { moduleRootsMissing: [null, 3, {}] },
    });
    assert.deepEqual(missingRootLines(classifyLintRun(0, odd, true)), []);
  });
});
