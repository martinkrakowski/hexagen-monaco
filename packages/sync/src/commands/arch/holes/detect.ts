/**
 * Finds generated scaffolds nobody has implemented yet ("holes").
 *
 * Pure: source text in, findings out. The generator itself is the oracle: the
 * refusal bodies and untouched templates searched for here are rendered by the
 * functions `hexagen sync` emits with (`generateUseCaseFromPort`,
 * `generateAdapterFromPort`, the default and the manifest's own stub
 * templates), so a changed template changes the detector with it.
 *
 * Searching for the words "Not implemented" would not do. They also stand in
 * comments, in tests, and in the guards of finished classes (`if (!deps) throw
 * new Error("Not implemented: X")`). Two things together identify a scaffold:
 * the `@generated` marker on top of the file, and a body that is still, as a
 * whole, what the generator wrote.
 */
import { ts } from "ts-morph";
import {
  generateAdapterFromPort,
  generateUseCaseFromPort,
  type PortAnalysisResult,
} from "../../../generators/port-analyzer.js";
import { DEFAULT_TEMPLATES } from "../../../domain/stub-templates.js";
import {
  interpolateWithLog,
  type StubKind,
} from "../../../domain/services/stub-template-resolver.js";
import type { StubTemplates } from "../../../types/manifest.js";

/** Why a declaration was reported. */
export type HoleShape =
  /** One or more methods whose whole body is the generator's refusal. */
  | "refusing-members"
  /** A port with no members, or a class with no behaviour at all. */
  | "empty-declaration"
  /** The file still is the template it was rendered from. */
  | "untouched-template";

export interface Hole {
  /** Workspace-relative, `/`-separated. */
  file: string;
  /** 1-based line of the declaration. */
  line: number;
  context: string;
  kind: StubKind;
  /** The port, use case, adapter or domain type the scaffold declares. */
  name: string;
  /** The ports it says it implements. Empty for ports and domain types. */
  implements: string[];
  /** The unimplemented methods; empty when the whole declaration is the hole. */
  members: string[];
  shape: HoleShape;
}

export interface FileFindings {
  /** Scaffold body, and the file still says it was generated. */
  holes: Hole[];
  /**
   * Scaffold body without a generated marker: a scaffold whose header was
   * removed, or a refusal written on purpose. Listed so that nothing
   * disappears, never counted.
   */
  unmarked: Hole[];
}

export interface ScaffoldFile {
  file: string;
  context: string;
  kind: StubKind;
  text: string;
}

/** The file has syntax errors, so nothing about it can be claimed. */
export class UnparseableScaffoldError extends Error {}

const NAME = "HxScaffoldName";
const METHOD = "hxScaffoldMethod";
const MARKER = /@generated\b/;

const SHELL_KINDS: ReadonlySet<StubKind> = new Set<StubKind>([
  "adapter",
  "useCase",
  "domainService",
]);
const PORT_KINDS: ReadonlySet<StubKind> = new Set<StubKind>([
  "inPort",
  "outPort",
]);

interface TemplatePattern {
  tokens: string[];
  /** `[prefix, suffix]` the template puts around the name in its class name. */
  affixes: [string, string] | null;
  refusals: string[][];
}

export interface ScaffoldPatterns {
  /** Refusal bodies emitted from an analysed port, in terms of METHOD. */
  portRefusals: string[][];
  templates: Record<StubKind, TemplatePattern[]>;
}

/**
 * The code tokens of `text`: comments and whitespace gone, string quotes
 * normalised, semicolons and trailing commas dropped. Those are the differences
 * a formatter makes to a file nobody has edited.
 */
export function codeTokens(text: string): string[] {
  const scanner = ts.createScanner(
    ts.ScriptTarget.ESNext,
    /* skipTrivia */ true,
    ts.LanguageVariant.Standard,
    text,
  );
  const out: string[] = [];
  for (
    let kind = scanner.scan();
    kind !== ts.SyntaxKind.EndOfFileToken;
    kind = scanner.scan()
  ) {
    if (kind === ts.SyntaxKind.SemicolonToken) continue;
    if (
      (kind === ts.SyntaxKind.CloseParenToken ||
        kind === ts.SyntaxKind.CloseBraceToken ||
        kind === ts.SyntaxKind.CloseBracketToken) &&
      out[out.length - 1] === ","
    ) {
      out.pop();
    }
    out.push(
      kind === ts.SyntaxKind.StringLiteral ||
        kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral
        ? JSON.stringify(scanner.getTokenValue())
        : scanner.getTokenText(),
    );
  }
  return out;
}

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true);
}

function syntaxErrorCount(source: ts.SourceFile): number {
  // Present on every parsed SourceFile, but not in the public typings.
  const { parseDiagnostics } = source as unknown as {
    parseDiagnostics?: readonly unknown[];
  };
  return parseDiagnostics?.length ?? 0;
}

function classesOf(source: ts.SourceFile): ts.ClassDeclaration[] {
  return source.statements.filter(ts.isClassDeclaration);
}

function bodyTokens(
  method: ts.MethodDeclaration,
  source: ts.SourceFile,
): string[] {
  return method.body ? codeTokens(method.body.getText(source)) : [];
}

const refuses = (tokens: readonly string[]): boolean =>
  tokens.includes("throw") ||
  tokens.some((t, i) => t === "new" && tokens[i + 1] === "Error");

function refusalBodies(text: string): string[][] {
  const source = parse("scaffold.ts", text);
  return classesOf(source)
    .flatMap((c) => c.members.filter(ts.isMethodDeclaration))
    .map((m) => bodyTokens(m, source))
    .filter(refuses);
}

function templatePattern(rendered: string): TemplatePattern {
  const source = parse("scaffold.ts", rendered);
  const className = classesOf(source)[0]?.name?.text ?? "";
  const at = className.indexOf(NAME);
  return {
    tokens: codeTokens(rendered),
    affixes:
      at < 0
        ? null
        : [className.slice(0, at), className.slice(at + NAME.length)],
    refusals: refusalBodies(rendered),
  };
}

/** Render every scaffold this project's generator can emit into patterns. */
export function buildScaffoldPatterns(
  scope: string,
  manifestTemplates: StubTemplates | undefined,
): ScaffoldPatterns {
  const port: PortAnalysisResult = {
    interfaceName: "HxScaffoldPort",
    methods: [
      { name: METHOD, parameters: [], returnType: "void", isAsync: false },
    ],
    imports: [],
    filePath: "",
  };
  const templates = {} as Record<StubKind, TemplatePattern[]>;
  for (const kind of Object.keys(DEFAULT_TEMPLATES) as StubKind[]) {
    // The defaults stay in the list beside a manifest override: a project may
    // hold scaffolds emitted before it configured its own templates.
    const bodies = [DEFAULT_TEMPLATES[kind], manifestTemplates?.[kind]];
    templates[kind] = bodies
      .filter((body): body is string => typeof body === "string")
      .map((body) =>
        templatePattern(
          interpolateWithLog(body, NAME, kind, { scope, warn: () => {} }),
        ),
      );
  }
  return {
    portRefusals: [
      ...refusalBodies(generateUseCaseFromPort(port, NAME, [])),
      ...refusalBodies(generateAdapterFromPort(port, NAME)),
    ],
    templates,
  };
}

/**
 * The kinds whose manifest template carries no `@generated` marker. A stub from
 * such a template cannot be told from hand-written code, so it is never
 * counted; the caller says so instead of reporting a low number.
 */
export function templatesWithoutMarker(
  manifestTemplates: StubTemplates | undefined,
): StubKind[] {
  return (Object.keys(DEFAULT_TEMPLATES) as StubKind[]).filter((kind) => {
    const body = manifestTemplates?.[kind];
    return typeof body === "string" && !MARKER.test(commentsAt(body, 0));
  });
}

function matches(
  pattern: readonly string[],
  actual: readonly string[],
  placeholder: string,
  value: string,
): boolean {
  return (
    pattern.length > 0 &&
    pattern.length === actual.length &&
    pattern.every((t, i) => t.split(placeholder).join(value) === actual[i])
  );
}

/** The `{name}` a declaration called `declared` was rendered with, if any. */
function renderedName(
  declared: string,
  affixes: [string, string] | null,
): string | null {
  if (affixes === null) return null;
  const [prefix, suffix] = affixes;
  if (declared.length <= prefix.length + suffix.length) return null;
  if (!declared.startsWith(prefix) || !declared.endsWith(suffix)) return null;
  return declared.slice(prefix.length, declared.length - suffix.length);
}

function isRefusal(
  body: readonly string[],
  method: string,
  className: string,
  kind: StubKind,
  patterns: ScaffoldPatterns,
): boolean {
  if (patterns.portRefusals.some((p) => matches(p, body, METHOD, method))) {
    return true;
  }
  return patterns.templates[kind].some((template) => {
    const name = renderedName(className, template.affixes);
    return (
      name !== null &&
      template.refusals.some((p) => matches(p, body, NAME, name))
    );
  });
}

function commentsAt(text: string, from: number): string {
  return (ts.getLeadingCommentRanges(text, from) ?? [])
    .map((c) => text.slice(c.pos, c.end))
    .join("\n");
}

function heritage(
  node: ts.ClassDeclaration,
  token: ts.SyntaxKind.ExtendsKeyword | ts.SyntaxKind.ImplementsKeyword,
  source: ts.SourceFile,
): string[] {
  return (node.heritageClauses ?? [])
    .filter((clause) => clause.token === token)
    .flatMap((clause) => clause.types.map((t) => t.getText(source)));
}

function isEmptyShell(node: ts.ClassDeclaration): boolean {
  return node.members.every(
    (m) =>
      ts.isSemicolonClassElement(m) ||
      (ts.isConstructorDeclaration(m) &&
        (m.body === undefined || m.body.statements.length === 0)),
  );
}

/** Every hole in one file of a scaffold directory. */
export function detectHoles(
  input: ScaffoldFile,
  patterns: ScaffoldPatterns,
): FileFindings {
  const { file, context, kind, text } = input;
  const source = parse(file, text);
  if (syntaxErrorCount(source) > 0) {
    throw new UnparseableScaffoldError(`${file} does not parse as TypeScript`);
  }

  const findings: FileFindings = { holes: [], unmarked: [] };
  const generated = MARKER.test(commentsAt(text, 0));
  const add = (
    node: ts.ClassDeclaration | ts.InterfaceDeclaration,
    shape: HoleShape,
    members: string[] = [],
  ): void => {
    const anchor: ts.Node = node.name ?? node;
    (generated ? findings.holes : findings.unmarked).push({
      file,
      line:
        source.getLineAndCharacterOfPosition(anchor.getStart(source)).line + 1,
      context,
      kind,
      name: node.name?.text ?? "(anonymous)",
      implements: ts.isClassDeclaration(node)
        ? heritage(node, ts.SyntaxKind.ImplementsKeyword, source)
        : [],
      members,
      shape,
    });
  };

  if (PORT_KINDS.has(kind)) {
    // One member or type anywhere in the file means the contract has been
    // started, so an empty helper interface beside it is not a hole.
    const declarations = source.statements.filter(
      (s) => !ts.isImportDeclaration(s),
    );
    const first = declarations[0];
    if (
      first !== undefined &&
      ts.isInterfaceDeclaration(first) &&
      declarations.every(
        (s) =>
          ts.isInterfaceDeclaration(s) &&
          s.members.length === 0 &&
          s.heritageClauses === undefined,
      )
    ) {
      add(first, "empty-declaration");
    }
    return findings;
  }

  for (const node of classesOf(source)) {
    const className = node.name?.text ?? "";
    const refusing = node.members
      .filter(ts.isMethodDeclaration)
      .map((m) => ({
        name: m.name.getText(source),
        body: bodyTokens(m, source),
      }))
      .filter((m) => isRefusal(m.body, m.name, className, kind, patterns))
      .map((m) => m.name);
    if (refusing.length > 0) {
      add(node, "refusing-members", refusing);
      continue;
    }

    if (
      SHELL_KINDS.has(kind) &&
      isEmptyShell(node) &&
      heritage(node, ts.SyntaxKind.ExtendsKeyword, source).length === 0
    ) {
      add(node, "empty-declaration");
      continue;
    }

    const tokens = codeTokens(text);
    const untouched = patterns.templates[kind].some((template) => {
      const name = renderedName(className, template.affixes);
      return name !== null && matches(template.tokens, tokens, NAME, name);
    });
    if (untouched) add(node, "untouched-template");
  }
  return findings;
}
