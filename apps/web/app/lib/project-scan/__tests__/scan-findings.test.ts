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
      "a file by the name of the working copy",
      envelope({ fresh: [finding({ file: `${DIRS[1]}/a.ts` })] }),
    ],
  ])("states that the list is unusable: %s", (_, raw) => {
    expect(forward(raw)).toEqual({
      ...envelope(),
      collected: false,
      failureReason: expect.stringMatching(/cannot use/),
    });
  });

  it.each([
    "/srv/other/a.ts",
    "C:\\other\\a.ts",
    "../other/a.ts",
    "packages/../../a.ts",
  ])("sends no list when a file is outside the repository: %s", (file) => {
    for (const bucket of ["fresh", "baselined", "stale", "expired"]) {
      expect(
        forward(envelope({ [bucket]: [finding(), finding({ file })] })),
      ).toEqual({
        ...envelope(),
        collected: false,
        failureReason: "a finding names a file outside the repository",
      });
    }
  });

  it.each([
    "must use a typed contract (/srv/other/a.ts)",
    "File: ../other/a.ts",
    "File: packages/../../other/a.ts",
    "read by 'C:\\other\\a.ts'",
    "file:///srv/other/a.ts",
    "cannot read /other",
    "see [/srv/other/a.ts] and more",
    "read(C:\\other\\a.ts)",
    "File: (../other/a.ts)",
    "File: packages/../..)/other",
    "cannot read '/other'",
    "cannot read C:\\other",
    "import '../../../../../other/a' is not allowed",
  ])("replaces a text that names a place outside: %s", (message) => {
    const [read] = forward(envelope({ fresh: [finding({ message })] }))!.fresh;
    expect(read.message).toMatch(/names a place outside the repository/);
    expect(read.message).not.toContain("other");
    expect(read.file).toBe(finding().file);
  });

  it.each([
    "Relative import '../../infrastructure/db' crosses out of the 'domain' layer",
    "File: packages/orders/src/domain/order.ts",
    "'/server' subpaths only in: web. Other contexts use '@acme/orders'.",
    "see https://example.com/docs/layers and/or ./README.md",
    "Allowed: *.ts, ... / Fix: none",
    "File: app/[id]/page.tsx",
    "File: app/[...slug]/(.)photo/{a}/page.tsx",
    "import '../../(shop)/db' is not allowed (see [docs])",
  ])("keeps a text that stays inside: %s", (message) => {
    const read = forward(envelope({ fresh: [finding({ message })] }));
    expect(read?.fresh[0].message).toBe(message);
  });

  it("keeps the text about an import that is written as a full path", () => {
    const specifier = "/srv/shared/db";
    const message = `Illegal import from another module: '${specifier}'`;
    const read = forward(
      envelope({ fresh: [finding({ specifier, message })] }),
    );
    expect(read?.fresh[0].message).toBe(message);
  });

  it("replaces a finding's reason that names a place outside", () => {
    const reason = "read by /srv/other/a.ts";
    const [read] = forward(
      envelope({ baselined: [finding({ reason })] }),
    )!.baselined;
    expect(read.reason).toMatch(/reason .* names a place outside/);
    expect(read.reason).not.toContain("other");
    expect(read.message).toBe(finding().message);
  });

  it("keeps a finding's reason that stays inside", () => {
    const reason = "kept until ./src/a.ts is split";
    const read = forward(envelope({ baselined: [finding({ reason })] }));
    expect(read?.baselined[0].reason).toBe(reason);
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

  it("stays quick for the longest list of long names and texts", () => {
    const entry = finding({
      file: `${"a/".repeat(1000)}order.ts`,
      message: "'b' '../c' ".repeat(200),
    });
    const started = Date.now();
    const read = forward(
      envelope({ fresh: Array(MAX_SCAN_FINDINGS).fill(entry) }),
    );
    expect(read?.collected).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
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

  it("counts a lapsed finding once, though it is in two buckets", () => {
    const fresh = Array.from({ length: MAX_SCAN_FINDINGS }, (_, index) =>
      finding({ specifier: `x${index}` }),
    );
    const lapsed = fresh.map((entry) => ({ ...entry, expires: "2026-01-01" }));
    const read = forward(envelope({ fresh, expired: lapsed }));
    expect(read?.collected).toBe(true);
    expect(read?.expired).toHaveLength(MAX_SCAN_FINDINGS);

    const gone = finding({ specifier: "gone", expires: "2026-01-01" });
    const over = forward(envelope({ fresh, expired: [gone] }));
    expect(over?.failureCode).toBe("too-many");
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
