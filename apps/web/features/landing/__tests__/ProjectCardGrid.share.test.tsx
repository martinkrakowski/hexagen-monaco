import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { fireEvent, render, screen } from "@testing-library/react";
import { ProjectCardGrid } from "../ProjectCardGrid";

const project = {
  id: "p1",
  name: "Atlas",
  schemaVersion: 4,
  createdAt: 1,
  updatedAt: 1,
  formState: {} as never,
  manifestYaml: "system: atlas\nbounded_contexts: []\n",
  layers: [],
};

const shared: string[] = [];

const list = (allowed: boolean) =>
  render(
    <ProjectCardGrid
      projects={[project]}
      onLoadProject={() => {}}
      onDeleteProject={() => {}}
      onRenameProject={() => {}}
      canDeleteProject={() => false}
      canShareProject={() => allowed}
      onShareProject={(id) => shared.push(id)}
    />,
  );

describe("project list sharing", () => {
  it("shows no share or delete action without those rights", () => {
    list(false);
    assert.equal(screen.queryByRole("button", { name: "Share Atlas" }), null);
    assert.equal(screen.queryByRole("button", { name: "Delete Atlas" }), null);
  });

  it("asks to share the chosen project", () => {
    list(true);
    fireEvent.click(screen.getByRole("button", { name: "Share Atlas" }));
    assert.deepEqual(shared, ["p1"]);
  });
});
