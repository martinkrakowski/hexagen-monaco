import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseFinding } from "../../src/domain/findings/parse-finding.js";

/**
 * docs/what-a-green-check-means.md tells users what the checks do not cover.
 * Its "Known limits" list is written by hand, so it is held to the findings
 * records here: a record that is not fixed must be linked, and a fixed one
 * must not be.
 */

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const PAGE = "docs/what-a-green-check-means.md";
const page = fs.readFileSync(path.join(REPO_ROOT, PAGE), "utf8");

/** Every tracked finding record, of templates and components alike. */
function findingFiles(): string[] {
  return execFileSync("git", ["ls-files", "--", ":(glob)**/findings/*.md"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean);
}

function statusOf(file: string): string {
  const parsed = parseFinding(
    fs.readFileSync(path.join(REPO_ROOT, file), "utf8"),
  );
  if (!parsed.success) {
    throw new Error(`${file}: ${parsed.error.message}`);
  }
  return String(parsed.value.frontMatter.get("status"));
}

/** Relative link targets of the page, without their `#heading` part. */
function linkedFiles(markdown: string): string[] {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)]
    .map(([, target]) => target as string)
    .filter((target) => !/^(https?:|#)/.test(target))
    .map((target) => path.posix.join("docs", target.split("#")[0] as string));
}

describe("docs/what-a-green-check-means.md", () => {
  it("lists exactly the findings that are not fixed", () => {
    const unfixed = findingFiles().filter((f) => statusOf(f) !== "fixed");
    // Not an empty scan: both kinds of record exist today.
    expect(unfixed.some((f) => f.startsWith("tools/"))).toBe(true);
    expect(unfixed.some((f) => f.startsWith("packages/"))).toBe(true);

    const listed = linkedFiles(page.slice(page.indexOf("## Known limits")));
    expect(listed.filter((f) => f.includes("/findings/")).sort()).toEqual(
      unfixed.sort(),
    );
  });

  it("links only to files that exist", () => {
    const missing = linkedFiles(page).filter(
      (f) => !fs.existsSync(path.join(REPO_ROOT, f)),
    );
    expect(missing).toEqual([]);
  });

  it("does not claim more than a structure check", () => {
    expect(page).toContain("Hexagen checks structure, not behaviour.");
    expect(page).not.toMatch(/\b(verified|proved|proven)\b/i);
  });
});
