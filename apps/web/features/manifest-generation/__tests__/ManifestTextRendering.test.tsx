import { describe, it, vi } from "vitest";
import assert from "node:assert/strict";
import { render, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { parseYamlToViewData } from "@hexagen/manifest-generation";
import { ManifestYamlSidebar } from "../ManifestYamlSidebar";
import { generateMermaidDiagram } from "../generate-mermaid-diagram";
import { MermaidDiagramView } from "../MermaidDiagramView";

vi.mock("next/script", () => ({
  default: function Script({ onLoad }: { onLoad: () => void }) {
    useEffect(() => onLoad(), [onLoad]);
    return null;
  },
}));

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
    const initialize = vi.fn();
    window.mermaid = {
      initialize,
      render: async () => ({ svg: "<svg></svg>" }),
    };
    render(<MermaidDiagramView mermaidCode="classDiagram" />);
    await waitFor(() => assert.ok(initialize.mock.calls.length > 0));
    assert.equal(initialize.mock.calls[0][0].securityLevel, "strict");
  });
});
