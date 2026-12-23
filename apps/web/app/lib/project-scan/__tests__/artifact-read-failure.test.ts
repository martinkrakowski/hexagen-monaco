import { describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { ingestHandoffZip } from "../artifact-parse";
import {
  resolveInstallationRoot,
  scanWorkspaceBaseDir,
} from "../workspace-root";

// Only `open` fails, with the text Node gives it. Everything else is real.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open = (file: string) =>
    Promise.reject(new Error(`EIO: i/o error, open '${file}'`));
  const mocked = { ...actual, open };
  return { ...mocked, default: mocked };
});

describe("a handoff file that cannot be read", () => {
  it("is named by its place in the zip, not in the working folder", async () => {
    const zip = new JSZip();
    zip.file("handoff/hexagen-report.md", "# Report");
    const outcome = await ingestHandoffZip({
      zip: Buffer.from(await zip.generateAsync({ type: "uint8array" })),
      projectName: "Demo",
    });

    const sent = JSON.stringify(outcome);
    expect(sent).toContain(
      "hexagen-report.md could not be read (EIO: i/o error, open './handoff/hexagen-report.md')",
    );
    expect(sent).not.toContain(scanWorkspaceBaseDir());
    expect(sent).not.toContain(resolveInstallationRoot());
  });
});
