/**
 * The ways a source file names another module besides `import … from`.
 *
 * The layer and context rules are about dependencies. A re-export, or a call
 * that loads a module by a literal path, is the same dependency as the import
 * declaration that could replace it, so the same rules apply to it with the
 * same grants: a re-export of an allowed package is allowed. The form travels
 * with the reference only so a finding can say which one it is.
 */
import { Node, ts, type SourceFile } from "ts-morph";

export type ReferenceForm =
  | "import"
  | "re-export"
  | "dynamic import"
  | "import type"
  | "import equals"
  | "require";

export interface ModuleReference {
  form: ReferenceForm;
  specifier: string;
  line: number;
  /** The file the specifier resolves to, if it is part of the project. */
  target: () => SourceFile | undefined;
}

export interface OtherReferences {
  /** Literal specifiers, in source order. */
  references: ModuleReference[];
  /**
   * Lines of `import(…)` and `require(…)` calls whose path is computed. No rule
   * can judge them, so they are named rather than passed over.
   */
  computed: number[];
}

/** `import x from "y"` is left out: the caller reads those itself. */
function formOf(literal: Node): Exclude<ReferenceForm, "import"> | null {
  const parent = literal.getParent();
  if (Node.isImportDeclaration(parent)) return null;
  if (Node.isExportDeclaration(parent)) return "re-export";
  if (Node.isExternalModuleReference(parent)) return "import equals";
  if (Node.isCallExpression(parent)) {
    return parent.getExpression().getKind() === ts.SyntaxKind.ImportKeyword
      ? "dynamic import"
      : null;
  }
  // `import("x").T` in a type position.
  return "import type";
}

/** `import(…)` and `require(…)` calls. */
function moduleCalls(source: ts.SourceFile): ts.CallExpression[] {
  if (!/\b(?:import|require)\b/.test(source.text)) return [];
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require"))
    ) {
      calls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

/** `declare const require: …` names the module loader, not a function of the file. */
function isAmbient(declaration: Node): boolean {
  const flags = ts.getCombinedModifierFlags(
    declaration.compilerNode as ts.Declaration,
  );
  return (flags & ts.ModifierFlags.Ambient) !== 0;
}

/** A project's own function that happens to be called `require`. */
function isOwnRequire(file: SourceFile, call: ts.CallExpression): boolean {
  const name = file.getDescendantAtPos(call.expression.getStart());
  return (name?.getSymbol()?.getDeclarations() ?? []).some(
    (declaration) =>
      !declaration.getSourceFile().isDeclarationFile() &&
      !isAmbient(declaration) &&
      !declaration.getText().includes("createRequire"),
  );
}

function resolveFromFile(
  file: SourceFile,
  specifier: string,
): SourceFile | undefined {
  // The checker resolves `require` in JavaScript files only.
  const project = file.getProject();
  const { resolvedModule } = ts.resolveModuleName(
    specifier,
    file.getFilePath(),
    project.getCompilerOptions(),
    project.getModuleResolutionHost(),
  );
  return (
    resolvedModule && project.getSourceFile(resolvedModule.resolvedFileName)
  );
}

export function collectOtherReferences(file: SourceFile): OtherReferences {
  const source = file.compilerNode;
  const lineOf = (node: ts.Node) =>
    source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  // The compiler's own list of the modules a file depends on.
  const references = file.getImportStringLiterals().flatMap((literal) => {
    const form = formOf(literal);
    if (form === null) return [];
    const reference: ModuleReference = {
      form,
      specifier: literal.getLiteralValue(),
      line: literal.getStartLineNumber(),
      target: () => {
        const declaration = literal.getSymbol()?.getDeclarations()[0];
        return Node.isSourceFile(declaration) ? declaration : undefined;
      },
    };
    return [reference];
  });

  const computed: number[] = [];
  for (const call of moduleCalls(source)) {
    const isRequire = call.expression.kind === ts.SyntaxKind.Identifier;
    if (isRequire && isOwnRequire(file, call)) continue;
    const [argument] = call.arguments;
    if (argument === undefined || !ts.isStringLiteralLike(argument)) {
      computed.push(lineOf(call));
    } else if (isRequire) {
      const specifier = argument.text;
      references.push({
        form: "require",
        specifier,
        line: lineOf(call),
        target: () => resolveFromFile(file, specifier),
      });
    }
  }
  references.sort((a, b) => a.line - b.line);
  return { references, computed };
}
