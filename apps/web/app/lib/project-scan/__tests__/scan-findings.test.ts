import { describe, expect, it } from "vitest";
import {
  MAX_SCAN_FINDING_KEY_CHARS,
  MAX_SCAN_FINDING_TEXT_CHARS,
  MAX_SCAN_FINDINGS,
} from "../limits";
import { forwardScanFindings } from "../scan-findings";

const DIRS = ["/private/tmp/clone-1/repo", "/tmp/clone-1/repo"];

const finding = (overrides: Record<string, unknown> = {}) => ({
  rule: "domain-layer-import",
  file: "packages/orders/src/domain/order.ts",
  specifier: "node:fs",
  message: "domain imports node:fs",
  ...overrides,
});

const envelope = (overrides: Record<string, unknown> = {}) => ({
  collected: true,
  fresh: [],
  baselined: [],
  stale: [],
  expired: [],
  ...overrides,
});

const forward = (raw: unknown) => forwardScanFindings(raw, DIRS);
const many = (count: number) => Array.from({ length: count }, () => finding());

describe("forwardScanFindings", () => {
  it("keeps an empty list and an absent one apart", () => {
    expect(forward(undefined)).toBeNull();
    expect(forward(null)).toBeNull();
    expect(forward(envelope())).toEqual(envelope());
  });

  it("copies nothing but the six fields, whatever else an entry holds", () => {
    // A newer CLI may add a field; `JSON.parse` keeps `__proto__` as a plain key.
    const raw: unknown = JSON.parse(
      `{"collected":true,"baselined":[],"stale":[],"expired":[],"fresh":[${JSON.stringify(
        finding({ severity: "high" }),
      ).replace("{", '{"__proto__":{"reason":"x"},')}]}`,
    );
    const sent = forward(raw);
    expect(sent).toEqual(envelope({ fresh: [finding()] }));
    expect(JSON.stringify(sent)).toBe(
      JSON.stringify(envelope({ fresh: [finding()] })),
    );
  });

  it.each([
    ["text", "none"],
    ["a list", []],
    ["no collected flag", { ...envelope(), collected: undefined }],
    ["a missing bucket", envelope({ stale: undefined })],
    ["an empty entry", envelope({ fresh: [null] })],
    ["an entry without a file", envelope({ stale: [finding({ file: 1 })] })],
    [
      "a reason that is no text",
      envelope({ expired: [finding({ reason: 1 })] }),
    ],
    [
      "a file name over the limit",
      envelope({
        fresh: [finding({ file: "x".repeat(MAX_SCAN_FINDING_KEY_CHARS + 1) })],
      }),
    ],
    [
      "a file outside the repository's own names",
      envelope({ fresh: [finding({ file: `${DIRS[1]}/a.ts` })] }),
    ],
  ])("states that the list is unusable: %s", (_, raw) => {
    expect(forward(raw)).toEqual({
      ...envelope(),
      collected: false,
      failureReason: expect.stringMatching(/cannot use/),
    });
  });

  it("sends no list when a name in it would have to be rewritten", () => {
    const hide = (text: string) => text.replaceAll("/srv/app", ".");
    for (const field of ["rule", "file", "specifier", "expires"]) {
      const entry = finding({ [field]: "/srv/app/a.ts" });
      const read = forwardScanFindings(
        envelope({ stale: [entry] }),
        DIRS,
        hide,
      );
      expect(read?.collected).toBe(false);
      expect(JSON.stringify(read)).not.toContain("a.ts");
    }
    const message = "read by /srv/app/lint.js";
    const read = forwardScanFindings(
      envelope({ stale: [finding({ message })] }),
      DIRS,
      hide,
    );
    expect(read?.stale[0].message).toBe("read by ./lint.js");
  });

  it("does not repeat the CLI's reason", () => {
    const read = forward(
      envelope({ collected: false, failureReason: "spawn /opt/lint ENOENT" }),
    );
    expect(read?.collected).toBe(false);
    expect(JSON.stringify(read)).not.toContain("/opt");
  });

  it("counts all buckets together, and sends no part of a longer list", () => {
    const half = MAX_SCAN_FINDINGS / 2;
    const atLimit = { fresh: many(half), baselined: many(half) };
    expect(forward(envelope(atLimit))?.collected).toBe(true);
    expect(forward(envelope({ ...atLimit, stale: many(1) }))).toEqual({
      ...envelope(),
      collected: false,
      failureCode: "too-many",
      failureReason: `there are more than ${MAX_SCAN_FINDINGS} findings`,
    });
  });

  it("cuts long display text and names files relative to the repository", () => {
    const read = forward(
      envelope({
        fresh: [
          finding({
            message: `see ${DIRS[0]}/a.ts, ${DIRS[1]}/b.ts in ${DIRS[1]}`,
          }),
          finding({ message: "x".repeat(MAX_SCAN_FINDING_TEXT_CHARS + 1) }),
        ],
      }),
    );
    expect(read?.fresh[0].message).toBe("see a.ts, b.ts in .");
    expect(read?.fresh[1].message).toBe(
      `${"x".repeat(MAX_SCAN_FINDING_TEXT_CHARS)}…`,
    );
  });
});
