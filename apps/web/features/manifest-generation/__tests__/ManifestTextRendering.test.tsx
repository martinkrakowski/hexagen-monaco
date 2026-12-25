import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { render, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseYamlToViewData } from "@hexagen/manifest-generation";
import { ManifestYamlSidebar } from "../ManifestYamlSidebar";
import { generateMermaidDiagram } from "../generate-mermaid-diagram";
import { MermaidDiagramView } from "../MermaidDiagramView";

const diagramLibrary = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async () => ({ svg: "<svg></svg>" })),
}));

vi.mock("mermaid", () => ({ default: diagramLibrary }));

const MARKUP = '<img src="x">';

describe("manifest text outside the validation report", () => {
  it("is shown as written in the YAML sidebar", () => {
    const yaml = [
      `scope: ${MARKUP}`,
      `# ${MARKUP}`,
      `!" data-x="y !`,
      `- "a! ${MARKUP}`,
    ].join("\n");
    const { container } = render(
      <ManifestYamlSidebar
        yamlString={yaml}
        viewData={parseYamlToViewData(yaml)}
      />,
    );
    assert.equal(container.querySelector("img"), null);
    assert.equal(container.querySelector("[data-x]"), null);
  });

  it("stays on its own member line in the diagram source", () => {
    const viewData = parseYamlToViewData(
      [
        "bounded_contexts:",
        "  - name: billing",
        "    layers:",
        "      application:",
        "        ports:",
        '          in: ["a\\n}\\nclass Extra"]',
        '          out: ["b\\r\\nclass Other"]',
        "      infrastructure:",
        '        adapters: ["b\\nAdapter"]',
      ].join("\n"),
    );
    const source = generateMermaidDiagram(viewData);
    assert.doesNotMatch(source, /^\s*(\}\s*)?class (Extra|Other)/m);
    assert.equal(source.match(/^\s*\}$/gm)?.length, 1);
  });

  it("adds no directive to the diagram source from a name", () => {
    const names = [
      '%%{init: {"theme":"forest"}}%%',
      "%%%%{{init}}%%",
      "%%\\n%{init}%%",
    ];
    const viewData = parseYamlToViewData(
      [
        "bounded_contexts:",
        "  - name: billing",
        "    layers:",
        "      application:",
        "        ports:",
        `          in: [${names.map((n) => JSON.stringify(n)).join(", ")}]`,
        `          out: [${JSON.stringify(names[0])}]`,
        "      infrastructure:",
        `        adapters: [${JSON.stringify(names[0])}]`,
      ].join("\n"),
    );
    const source = generateMermaidDiagram(viewData);
    // The only directive is the one the generator writes on the first line.
    assert.equal(source.match(/%%\{/g)?.length, 1);
  });

  it("is rendered by the diagram library in strict mode", async () => {
    render(<MermaidDiagramView mermaidCode="classDiagram" />);
    await waitFor(() =>
      assert.ok(diagramLibrary.initialize.mock.calls.length > 0),
    );
    assert.equal(
      diagramLibrary.initialize.mock.calls[0][0].securityLevel,
      "strict",
    );
  });

  it("the diagram view does not request a script from another site", async () => {
    const code = [
      "classDiagram",
      '</script><script src="https://cdn.jsdelivr.net/npm/x.js"></script>',
    ].join("\n");
    const { container } = render(<MermaidDiagramView mermaidCode={code} />);
    await waitFor(() =>
      assert.doesNotMatch(container.textContent ?? "", /Rendering\.\.\./),
    );

    assert.equal(document.querySelector("script"), null);
    assert.equal(container.querySelector("pre")?.textContent, code);
    const moduleSource = readFileSync(
      join(import.meta.dirname, "../MermaidDiagramView.tsx"),
      "utf-8",
    );
    assert.doesNotMatch(moduleSource, /cdn\.jsdelivr\.net|next\/script/);
  });
});
