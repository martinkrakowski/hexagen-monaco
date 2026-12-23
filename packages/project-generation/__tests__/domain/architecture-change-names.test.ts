import { describe, it } from "vitest";
import assert from "node:assert/strict";

import {
  applyCommands,
  projectConfigSchema,
} from "@hexagen/project-configuration";
import { findInvalidManifestNames } from "@hexagen/sync";

const spec = projectConfigSchema.parse({});

/** Every string of up to four characters from a mixed alphabet. */
function candidates(): string[] {
  const alphabet = ["a", "B", "0", "-", "_", ".", "/", "\\", "\0", " "];
  let last = [""];
  const all: string[] = [];
  for (let length = 1; length <= 4; length++) {
    last = last.flatMap((prefix) => alphabet.map((c) => prefix + c));
    all.push(...last);
  }
  return all;
}

describe("context names accepted by applyCommands", () => {
  it("are all usable as manifest names", () => {
    let accepted = 0;
    for (const name of candidates()) {
      const result = applyCommands(
        spec,
        [{ type: "add_context", name }],
        () => "id",
      );
      if (!result.success) continue;
      accepted++;
      assert.deepEqual(
        findInvalidManifestNames({
          bounded_contexts: result.value.spec.boundedContexts.map((c) => ({
            name: c.name,
          })),
        } as Parameters<typeof findInvalidManifestNames>[0]),
        [],
        JSON.stringify(name),
      );
    }
    assert.ok(accepted > 20, String(accepted));
  });
});
