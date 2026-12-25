import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { buildEngagementReport } from "../../../src/commands/report/build-report.js";
import { generateContextMapMermaid } from "../../../src/commands/report/context-map.js";
import { buildHandoffZip } from "../../../src/commands/report/handoff.js";
import { parseLintJson } from "../../../src/commands/report/lint-collect.js";
import { collectRatchetTrend } from "../../../src/commands/report/ratchet-trend.js";
import { renderReportHtml } from "../../../src/commands/report/render-html.js";
import { renderReportMarkdown } from "../../../src/commands/report/render-markdown.js";
import { reportCommand } from "../../../src/commands/report/index.js";
import { writeZipStore } from "../../../src/commands/report/zip-store.js";
import { parseReportBaseline } from "../../../src/commands/report/baseline-read.js";
import type {
  GitReader,
  LintCollector,
} from "../../../src/commands/report/types.js";
import type { Manifest } from "../../../src/types/manifest.js";

const manifest: Manifest = {
  system: "acme-billing",
  bounded_contexts: [
    {
      name: "billing",
      type: "core",
      depends_on: ["shared"],
      layers: {
        application: { ports: { in: ["ChargePort"], out: ["LedgerPort"] } },
      },
    },
    {
      name: "shared",
      type: "shared-kernel",
      layers: { domain: {} },
    },
  ],
};

const silentGit: GitReader = {
  logFollow: () => [],
  show: () => null,
};

describe("parseReportBaseline", () => {
  it("parses a version-1 entry with a non-empty specifier", () => {
    const parsed = parseReportBaseline(
      '{"version":1,"entries":[{"rule":"r","file":"a.ts","specifier":"zod"}]}',
    );
    assert.deepEqual(parsed, {
      version: 1,
      entries: [{ rule: "r", file: "a.ts", specifier: "zod" }],
    });
  });

  it("accepts an empty specifier used for non-import findings", () => {
    const parsed = parseReportBaseline(
      '{"version":1,"entries":[{"rule":"r","file":"a.ts","specifier":""}]}',
    );
    assert.equal(parsed.entries[0]?.specifier, "");
  });

  it("rejects impossible calendar dates", () => {
    assert.throws(
      () =>
        parseReportBaseline(
          '{"version":1,"entries":[{"rule":"r","file":"a.ts","specifier":"s","expires":"2026-02-31"}]}',
        ),
      /invalid calendar date/,
    );
    assert.throws(
      () =>
        parseReportBaseline(
          '{"version":1,"entries":[{"rule":"r","file":"a.ts","specifier":"s","expires":"2026-04-31"}]}',
        ),
      /invalid calendar date/,
    );
  });
});

describe("generateContextMapMermaid", () => {
  it("emits a flowchart of depends_on and a classDiagram of ports", () => {
    const mermaid = generateContextMapMermaid(manifest);
    assert.match(mermaid, /flowchart LR/);
    assert.match(mermaid, /ctx0 --> ctx1/);
    assert.match(mermaid, /classDiagram/);
    assert.match(mermaid, /\+ChargePort/);
    assert.match(mermaid, /-LedgerPort/);
  });
});

describe("collectRatchetTrend", () => {
  it("reads entry counts from git history of the baseline file", () => {
    const git: GitReader = {
      logFollow: () => [
        { hash: "aaa", isoDate: "2026-08-01T00:00:00Z", subject: "grow" },
        { hash: "bbb", isoDate: "2026-07-01T00:00:00Z", subject: "seed" },
      ],
      show: (hash) =>
        hash === "aaa"
          ? '{"version":1,"entries":[{"rule":"r","file":"a.ts","specifier":"s"},{"rule":"r","file":"b.ts","specifier":"s"}]}'
          : '{"version":1,"entries":[{"rule":"r","file":"a.ts","specifier":"s"}]}',
    };
    const trend = collectRatchetTrend(
      git,
      ".architecture/arch-lint-baseline.json",
    );
    assert.deepEqual(
      trend.map((p) => p.entryCount),
      [2, 1],
    );
  });
});

describe("buildEngagementReport", () => {
  it("builds mermaid, ledger, drift, and trend without a live linter", async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-report-"));
    await fs.mkdir(path.join(temp, ".architecture"), { recursive: true });
    await fs.writeFile(
      path.join(temp, ".architecture", "arch-lint-baseline.json"),
      '{"version":1,"entries":[{"rule":"npm-package-in-domain","file":"a.ts","specifier":"zod","reason":"tracked","expires":"2027-01-01"}]}\n',
      "utf8",
    );
    const lint: LintCollector = {
      collect: () => ({
        fresh: [
          {
            rule: "cross-package-import",
            file: "b.ts",
            specifier: "@acme/x",
            message: "illegal",
          },
        ],
        baselined: [],
        stale: [],
        expired: [],
        collected: true,
      }),
    };
    const report = buildEngagementReport({
      workspaceRoot: temp,
      manifest,
      generatedAt: "2026-08-17T00:00:00.000Z",
      git: silentGit,
      lint,
    });
    assert.equal(report.systemName, "acme-billing");
    assert.equal(report.contextCount, 2);
    assert.equal(report.suppressions[0]?.reason, "tracked");
    assert.equal(report.drift.fresh.length, 1);
    const md = renderReportMarkdown(report);
    assert.match(md, /acme-billing/);
    assert.match(md, /Fresh \(regressions\)/);
    assert.match(md, /tracked/);
    const html = renderReportHtml(report);
    assert.match(html, /mermaid/);
    assert.doesNotMatch(html, /next\.js/i);
    await fs.rm(temp, { recursive: true, force: true });
  });
});

describe("handoff zip", () => {
  it("packs report + manifest + baseline + ledger", async () => {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-handoff-"));
    await fs.mkdir(path.join(temp, ".architecture"), { recursive: true });
    await fs.writeFile(
      path.join(temp, ".architecture", "manifest.yaml"),
      "system: acme-billing\nbounded_contexts: []\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(temp, ".architecture", "layout.yaml"),
      "contexts: {}\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(temp, ".architecture", "arch-lint-baseline.json"),
      '{"version":1,"entries":[]}\n',
      "utf8",
    );
    const report = buildEngagementReport({
      workspaceRoot: temp,
      manifest,
      generatedAt: "2026-08-17T00:00:00.000Z",
      git: silentGit,
    });
    const zip = buildHandoffZip(report, temp);
    assert.ok(zip.length > 100);
    assert.equal(zip.subarray(0, 2).toString("utf8"), "PK");
    const names = ["hexagen-report.md", "manifest.yaml", "layout.yaml"];
    for (const name of names) {
      assert.ok(zip.includes(Buffer.from(name)), `zip should contain ${name}`);
    }
    await fs.rm(temp, { recursive: true, force: true });
  });

  it("round-trips a store zip local header", () => {
    const buf = writeZipStore([{ name: "a.txt", content: "hello" }]);
    assert.equal(buf.readUInt32LE(0), 0x04034b50);
  });
});

describe("parseLintJson", () => {
  it("reads the last JSON object from mixed stdout", () => {
    const parsed = parseLintJson(
      '[arch-lint] hello\n{"fresh":[{"rule":"r","file":"f.ts","specifier":"s","message":"m"}],"baselined":[],"stale":[],"expired":[]}\n',
    );
    assert.equal(parsed.collected, true);
    assert.equal(parsed.fresh[0]?.file, "f.ts");
  });
});

describe("reportCommand", () => {
  it("writes markdown, html, and a handoff zip in a fixture tree", async () => {
    const temp = await fs.mkdtemp(
      path.join(os.tmpdir(), "hexagen-report-cmd-"),
    );
    await fs.mkdir(path.join(temp, ".architecture"), { recursive: true });
    await fs.writeFile(
      path.join(temp, ".architecture", "manifest.yaml"),
      `system: acme-billing
scope: acme
architecture: modular-monolith
bounded_contexts:
  - name: shared
    type: shared-kernel
    layers:
      domain: {}
`,
      "utf8",
    );
    try {
      execFileSync("git", ["init"], { cwd: temp, stdio: "ignore" });
    } catch {
      // report still works without git history
    }
    const written = await reportCommand({
      cwd: temp,
      out: "out",
      handoff: true,
    });
    const md = await fs.readFile(written.markdownPath, "utf8");
    const html = await fs.readFile(written.htmlPath, "utf8");
    assert.match(md, /acme-billing/);
    assert.match(html, /mermaid/);
    assert.ok(written.handoffPath);
    const zip = await fs.readFile(written.handoffPath);
    assert.equal(zip.subarray(0, 2).toString("utf8"), "PK");
    await fs.rm(temp, { recursive: true, force: true });
  });
});

describe("reportCommand output paths", () => {
  const lint: LintCollector = {
    collect: () => ({
      fresh: [],
      baselined: [],
      stale: [],
      expired: [],
      collected: true,
    }),
  };

  async function withProject(
    run: (project: string, outside: string) => Promise<void>,
  ): Promise<void> {
    const temp = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "hexagen-report-out-")),
    );
    const project = path.join(temp, "project");
    const outside = path.join(temp, "outside");
    await fs.mkdir(path.join(project, ".architecture"), { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(
      path.join(project, ".architecture", "manifest.yaml"),
      `system: acme-billing
scope: acme
architecture: modular-monolith
bounded_contexts:
  - name: shared
    type: shared-kernel
    layers:
      domain: {}
`,
      "utf8",
    );
    try {
      await run(project, outside);
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  }

  async function linkedFile(link: string, target: string): Promise<void> {
    await fs.writeFile(target, "keep", "utf8");
    await fs.symlink(target, link);
  }

  function namesLink(file: string): (e: Error) => boolean {
    return (e) =>
      e.message.includes(file) && e.message.includes("is a symbolic link");
  }

  it("does not write a report through a link", async () => {
    await withProject(async (project, outside) => {
      for (const [format, name] of [
        ["md", "hexagen-report.md"],
        ["html", "hexagen-report.html"],
      ] as const) {
        const link = path.join(project, name);
        const target = path.join(outside, name);
        await linkedFile(link, target);
        await assert.rejects(
          reportCommand({ cwd: project, format, lint }),
          namesLink(link),
        );
        assert.equal(await fs.readFile(target, "utf8"), "keep");
      }
    });
  });

  it("does not write a handoff zip through a link", async () => {
    await withProject(async (project, outside) => {
      const link = path.join(project, "hexagen-handoff.zip");
      const target = path.join(outside, "hexagen-handoff.zip");
      await linkedFile(link, target);
      await assert.rejects(
        reportCommand({ cwd: project, handoff: true, lint }),
        namesLink(link),
      );
      assert.equal(await fs.readFile(target, "utf8"), "keep");
      await assert.rejects(fs.lstat(path.join(project, "hexagen-report.md")));
    });
  });

  it("does not write a report when the output directory is a link", async () => {
    await withProject(async (project, outside) => {
      const elsewhere = path.join(path.dirname(project), "linked-out");
      for (const out of [path.join(project, "out"), elsewhere]) {
        await fs.symlink(outside, out);
        await assert.rejects(
          reportCommand({ cwd: project, out, lint }),
          namesLink(out),
        );
        assert.deepEqual(await fs.readdir(outside), []);
      }
    });
  });

  it("writes the report again over an ordinary file", async () => {
    await withProject(async (project) => {
      const written = await reportCommand({ cwd: project, lint });
      await fs.writeFile(written.markdownPath, "old".repeat(10_000), "utf8");
      await reportCommand({ cwd: project, lint });
      const md = await fs.readFile(written.markdownPath, "utf8");
      assert.match(md, /acme-billing/);
      assert.doesNotMatch(md, /oldold/);
    });
  });

  it("a link above the workspace does not block the report", async () => {
    await withProject(async (project) => {
      const alias = path.join(path.dirname(project), "alias");
      await fs.symlink(path.dirname(project), alias);
      await reportCommand({ cwd: path.join(alias, "project"), lint });
      const md = await fs.readFile(
        path.join(project, "hexagen-report.md"),
        "utf8",
      );
      assert.match(md, /acme-billing/);
    });
  });

  it("an outside output directory whose parent is a link is still written", async () => {
    await withProject(async (project, outside) => {
      const alias = path.join(path.dirname(project), "alias");
      await fs.symlink(outside, alias);
      const out = path.join(alias, "reports");
      await reportCommand({ cwd: project, out, lint });
      const md = await fs.readFile(
        path.join(outside, "reports", "hexagen-report.md"),
        "utf8",
      );
      assert.match(md, /acme-billing/);
    });
  });
});
