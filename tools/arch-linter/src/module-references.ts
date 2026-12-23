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
   * Lines of `import(…)` and `require(…)` calls whose path is computed, or whose
   * `require` cannot be traced. No rule can judge them, so they are named rather
   * than passed over.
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

/** The expression inside parentheses and type-only wrappers, which change no value. */
export function unwrap(node: ts.Expression): ts.Expression {
  let inner = node;
  while (
    ts.isParenthesizedExpression(inner) ||
    ts.isAsExpression(inner) ||
    ts.isTypeAssertionExpression(inner) ||
    ts.isSatisfiesExpression(inner) ||
    ts.isNonNullExpression(inner)
  ) {
    inner = inner.expression;
  }
  return inner;
}

function declarationsAt(file: SourceFile, identifier: ts.Identifier): Node[] {
  const name = file.getDescendantAtPos(identifier.getStart(file.compilerNode));
  return name?.getSymbol()?.getDeclarations() ?? [];
}

/** What `declaration` imports from Node's module API, or null for anything else. */
function moduleApiImport(declaration: Node): string | null {
  const from = declaration
    .getFirstAncestorByKind(ts.SyntaxKind.ImportDeclaration)
    ?.getModuleSpecifierValue();
  if (from !== "node:module" && from !== "module") return null;
  // `createRequire as x` is `createRequire`; `m` and `* as m` are the module.
  return Node.isImportSpecifier(declaration) ? declaration.getName() : "module";
}

/** `createRequire` under any name its import gives it, or a member of its module. */
function isCreateRequire(file: SourceFile, callee: ts.Expression): boolean {
  if (ts.isIdentifier(callee)) {
    return declarationsAt(file, callee).some(
      (d) => moduleApiImport(d) === "createRequire",
    );
  }
  if (!ts.isPropertyAccessExpression(callee)) return false;
  const owner = unwrap(callee.expression);
  return (
    callee.name.text === "createRequire" &&
    ts.isIdentifier(owner) &&
    declarationsAt(file, owner).some((d) => moduleApiImport(d) !== null)
  );
}

/** Unknown is an answer: the call is then named as not checked. */
type RequireOrigin = "loader" | "own function" | "unknown";

function originOf(file: SourceFile, declaration: Node): RequireOrigin {
  if (Node.isImportSpecifier(declaration)) {
    const imported =
      declaration.getSymbol()?.getAliasedSymbol()?.getDeclarations() ?? [];
    return imported.some((d) => Node.isFunctionDeclaration(d))
      ? "own function"
      : "unknown";
  }
  if (declaration.getSourceFile().isDeclarationFile() || isAmbient(declaration))
    return "loader";
  if (Node.isFunctionDeclaration(declaration)) return "own function";
  if (!Node.isVariableDeclaration(declaration)) return "unknown";
  const initializer = declaration.compilerNode.initializer;
  const value = initializer && unwrap(initializer);
  if (!value) return "unknown";
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value))
    return "own function";
  return ts.isCallExpression(value) &&
    isCreateRequire(file, unwrap(value.expression))
    ? "loader"
    : "unknown";
}

/** Whether `require` here loads modules or is a function the project declares. */
function requireOrigin(
  file: SourceFile,
  identifier: ts.Identifier,
): RequireOrigin {
  const origins = declarationsAt(file, identifier).map((d) =>
    originOf(file, d),
  );
  // No declaration: the loader of a project without Node's types.
  if (origins.length === 0 || origins.includes("loader")) return "loader";
  return origins.includes("unknown") ? "unknown" : "own function";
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
    const origin = ts.isIdentifier(call.expression)
      ? requireOrigin(file, call.expression)
      : null;
    if (origin === "own function") continue;
    const [argument] = call.arguments;
    const literal = argument && unwrap(argument);
    if (origin === "unknown" || !literal || !ts.isStringLiteralLike(literal)) {
      computed.push(lineOf(call));
    } else if (origin === "loader" || literal !== argument) {
      // The compiler's list has `import("x")`, but not `import(("x"))`.
      const specifier = literal.text;
      references.push({
        form: origin === "loader" ? "require" : "dynamic import",
        specifier,
        line: lineOf(call),
        target: () => resolveFromFile(file, specifier),
      });
    }
  }
  references.sort((a, b) => a.line - b.line);
  return { references, computed };
}
