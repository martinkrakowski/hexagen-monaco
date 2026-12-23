import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { render } from "@testing-library/react";
import { parseYamlToViewData } from "@hexagen/manifest-generation";
import { ValidationReportView } from "../ValidationReportView";

const MARKUP = '<img src="x">';

function renderManifest(yaml: string) {
  return render(<ValidationReportView viewData={parseYamlToViewData(yaml)} />);
}

function assertTextOnly(container: HTMLElement) {
  assert.equal(container.querySelector("img, script, iframe, a"), null);
  assert.ok(container.textContent?.includes("<img"));
}

describe("ValidationReportView descriptions", () => {
  it("shows scope and architecture values as written", () => {
    const { container } = renderManifest(
      `scope: '${MARKUP}'\narchitecture: '${MARKUP}'\n`,
    );
    assertTextOnly(container);
    assert.equal(container.querySelectorAll("code").length, 2);
  });

  it("shows port and adapter names as written", () => {
    const { container } = renderManifest(
      [
        "scope: demo",
        "bounded_contexts:",
        "  - name: billing",
        "    layers:",
        "      application:",
        "        ports:",
        `          in: ['${MARKUP}!']`,
        `          out: ['${MARKUP}Port']`,
        "      infrastructure:",
        `        adapters: ['Other!${MARKUP}']`,
      ].join("\n"),
    );
    assertTextOnly(container);
  });

  it("shows the source quoted by a YAML parse error as written", () => {
    const { container } = renderManifest(`scope: "${MARKUP}\n`);
    assertTextOnly(container);
  });

  it("formats backtick spans as code elements", () => {
    const { container } = renderManifest("scope: demo\n");
    const code = container.querySelector("code");
    assert.equal(code?.textContent, "demo");
    assert.equal(
      code?.parentElement?.textContent,
      "Scope field present with value demo.",
    );
  });
});
