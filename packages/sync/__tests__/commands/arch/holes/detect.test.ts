import { describe, expect, it } from "vitest";
import {
  buildScaffoldPatterns,
  detectHoles,
  templatesWithoutMarker,
  UnparseableScaffoldError,
  type FileFindings,
} from "../../../../src/commands/arch/holes/detect.js";
import {
  generateAdapterFromPort,
  generateUseCaseFromPort,
  type PortAnalysisResult,
} from "../../../../src/generators/port-analyzer.js";
import { DEFAULT_TEMPLATES } from "../../../../src/domain/stub-templates.js";
import type { StubKind } from "../../../../src/domain/services/emission-plan-builder.js";
import { interpolate } from "../../../../src/template-engine.js";

const patterns = buildScaffoldPatterns("acme", undefined);

function detect(kind: StubKind, text: string, using = patterns): FileFindings {
  return detectHoles(
    { file: "packages/billing/src/x.ts", context: "billing", kind, text },
    using,
  );
}

const render = (template: string, name: string): string =>
  interpolate(template, { name, scope: "acme" }).output;

const port = (...methods: string[]): PortAnalysisResult => ({
  interfaceName: "LedgerPort",
  methods: methods.map((name) => ({
    name,
    parameters: [{ name: "id", type: "string", isOptional: false }],
    returnType: "Promise<void>",
    isAsync: true,
  })),
  imports: [],
  filePath: "/w/ledger.out-port.ts",
});

describe("detectHoles: what the generator emits is a hole", () => {
  it.each(Object.keys(DEFAULT_TEMPLATES) as StubKind[])(
    "the default %s template, as emitted",
    (kind) => {
      const found = detect(kind, render(DEFAULT_TEMPLATES[kind], "Invoice"));
      expect(found.unmarked).toEqual([]);
      expect(found.holes).toHaveLength(1);
      expect(found.holes[0]).toMatchObject({ context: "billing", kind });
      expect(found.holes[0]?.name).toContain("Invoice");
    },
  );

  it("an adapter and a use case generated from a port, one hole each naming every open method", () => {
    const adapter = detect(
      "adapter",
      generateAdapterFromPort(port("post", "read"), "LedgerAdapter", "./p.js"),
    );
    expect(adapter.holes).toEqual([
      expect.objectContaining({
        name: "LedgerAdapter",
        implements: ["LedgerPort"],
        members: ["post", "read"],
        shape: "refusing-members",
      }),
    ]);
    const useCase = detect(
      "useCase",
      generateUseCaseFromPort(port("post"), "PostEntry", [], "./p.js"),
    );
    expect(useCase.holes).toEqual([
      expect.objectContaining({ name: "PostEntry", members: ["post"] }),
    ]);
  });

  it("an adapter generated from a port that had no methods yet", () => {
    const text = generateAdapterFromPort(port(), "LedgerAdapter", "./p.js");
    expect(detect("adapter", text).holes).toEqual([
      expect.objectContaining({ shape: "empty-declaration", members: [] }),
    ]);
  });

  it("only the methods still open, once one is implemented", () => {
    const text = generateAdapterFromPort(
      port("post", "read"),
      "LedgerAdapter",
      "./p.js",
    ).replace("throw new Error('Not implemented: post');", "await save(id);");
    expect(detect("adapter", text).holes[0]?.members).toEqual(["read"]);
  });

  it("after a formatter changed quotes, semicolons and line breaks", () => {
    const text = generateAdapterFromPort(port("post"), "LedgerAdapter", "./p")
      .replace(/'/g, '"')
      .replace("(id: string)", "(\n    id: string,\n  )")
      .replace('post");', 'post")');
    expect(detect("adapter", text).holes).toHaveLength(1);
    const entity = render(DEFAULT_TEMPLATES.entity, "Invoice")
      .replace("return this.id;", "return this.id")
      .replace("private readonly id: string", "\nprivate readonly id: string,");
    expect(detect("entity", entity).holes).toHaveLength(1);
  });
});

describe("detectHoles: a project's own templates", () => {
  const useCase = `// @generated use-case scaffold
export class {name} {
  async execute(_input: unknown): Promise<never> {
    throw new Error('Not implemented: {name}');
  }
}
`;
  const own = buildScaffoldPatterns("acme", { useCase });

  it("are recognised, also after the class got its port and a second method", () => {
    const text = `// @generated use-case scaffold
import type { PayPort } from "../ports/in/pay.in-port.js";
export class Pay implements PayPort {
  async pay(_input: unknown): Promise<never> {
    throw new Error("Not implemented: Pay");
  }
  async execute(_input: unknown): Promise<never> {
    throw new Error("Not implemented: Pay");
  }
}
`;
    expect(detect("useCase", text, own).holes).toEqual([
      expect.objectContaining({ name: "Pay", members: ["pay", "execute"] }),
    ]);
    // The same file is not a scaffold of a project without that template.
    expect(detect("useCase", text)).toEqual({ holes: [], unmarked: [] });
  });

  it("without a @generated comment on top are named, because their stubs cannot be counted", () => {
    expect(templatesWithoutMarker({ useCase })).toEqual([]);
    expect(templatesWithoutMarker(undefined)).toEqual([]);
    expect(
      templatesWithoutMarker({
        useCase,
        adapter: "export class {name} {} // @generated",
      }),
    ).toEqual(["adapter"]);
  });
});

describe("detectHoles: what is not a hole", () => {
  const nothing = { holes: [], unmarked: [] };
  const generated = "// @generated adapter stub — edit freely\n";

  it("a guard in a finished class, whatever its message says", () => {
    const text = `${generated}export class LedgerAdapter {
  constructor(private readonly deps?: Deps) {}
  async post(id: string): Promise<void> {
    if (!this.deps) {
      throw new Error("Not implemented: post");
    }
    await this.deps.save(id);
  }
}
`;
    expect(detect("adapter", text)).toEqual(nothing);
  });

  it("a deliberate refusal in its own words", () => {
    const text = `${generated}export class LedgerAdapter {
  async remove(): Promise<void> {
    throw new Error("remove is not implemented: the ledger is append-only");
  }
}
`;
    expect(detect("adapter", text)).toEqual(nothing);
  });

  it("the words in a comment or in a string that is not thrown", () => {
    const text = `${generated}// Not implemented: post
export class LedgerAdapter {
  /** throw new Error('Not implemented: post'); */
  post(): string {
    return "Not implemented: post";
  }
}
`;
    expect(detect("adapter", text)).toEqual(nothing);
  });

  it("a class that inherits its behaviour, and one with only properties", () => {
    for (const body of [
      "export class LedgerAdapter extends BaseLedger {}",
      "export class LedgerAdapter { readonly post = post; }",
    ]) {
      expect(detect("adapter", `${generated}${body}\n`)).toEqual(nothing);
    }
  });

  it("a port with a member, an extends clause or a type beside it", () => {
    for (const body of [
      "export interface LedgerPort { post(): void }",
      "export interface LedgerPort extends Reader {}",
      "export type Entry = string; export interface LedgerPort {}",
    ]) {
      const text = `// @generated out-port stub\n${body}\n`;
      expect(detect("outPort", text)).toEqual(nothing);
    }
  });

  it("an entity that gained one method", () => {
    const text = render(DEFAULT_TEMPLATES.entity, "Invoice").replace(
      "getId(): string {",
      "isOpen(): boolean { return true; }\n  getId(): string {",
    );
    expect(detect("entity", text)).toEqual(nothing);
  });
});

describe("detectHoles: what it cannot claim", () => {
  it("lists a scaffold body without the generated marker, but does not count it", () => {
    const text = `/** Written by hand. */
export class LedgerAdapter {
  async remove(): Promise<void> {
    throw new Error("Not implemented: remove");
  }
}
`;
    const found = detect("adapter", text);
    expect(found.holes).toEqual([]);
    expect(found.unmarked).toEqual([
      expect.objectContaining({ name: "LedgerAdapter", members: ["remove"] }),
    ]);
  });

  it("does not take a marker further down for the header", () => {
    const text = `import { x } from "./x.js";
// @generated
export class LedgerAdapter {}
`;
    expect(detect("adapter", text).holes).toEqual([]);
  });

  it("refuses a file that does not parse", () => {
    expect(() => detect("adapter", "export class {")).toThrow(
      UnparseableScaffoldError,
    );
  });
});
