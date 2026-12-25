import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { renderReportHtml } from "../../../src/commands/report/render-html.js";
import type { EngagementReport } from "../../../src/commands/report/types.js";

const URL_TEXT = "https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js";

function report(mermaid: string): EngagementReport {
  return {
    generatedAt: "2026-01-01T00:00:00.000Z",
    workspaceRoot: "/workspace",
    systemName: "acme",
    mermaid,
    contextCount: 0,
    drift: {
      fresh: [],
      baselined: [],
      stale: [],
      expired: [],
      collected: true,
    },
    trend: [],
    suppressions: [],
    baselinePresent: false,
    layoutPresent: false,
  };
}

describe("report html", () => {
  it("the report html does not reference cdn.jsdelivr.net", () => {
    const plain = renderReportHtml(report("classDiagram"));
    assert.doesNotMatch(plain, /cdn\.jsdelivr\.net/);
    assert.doesNotMatch(plain, /<script/i);

    const source = `</pre><script src="${URL_TEXT}"></script>`;
    const html = renderReportHtml(report(source));
    assert.doesNotMatch(html, /<script/i);
    // The only occurrences are the diagram source shown as escaped text.
    assert.match(html, /&lt;script src=&quot;https:\/\/cdn\.jsdelivr\.net/);
    assert.doesNotMatch(html, /(src|href|from|import)\s*=?\s*\(?["']https?:/i);
  });
});
