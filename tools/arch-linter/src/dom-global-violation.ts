/**
 * `dom-global-in-domain`: a browser global used as a value in a `domain/` file.
 *
 * No import names a browser global, so the import rules cannot see one. This
 * rule reads the syntax tree: a comment, a string, a property that happens to
 * be called `location` and a type position are never a use. Whether a name is
 * bound by the file itself is a scope question, which the compiler's binder
 * answers whether or not the project's `lib` includes the DOM.
 *
 * Opt-in: `domain_globals.enforce: true` in `linter-config.yaml`.
 *
 * Pure module: no `console.*`, no `process.*`, no filesystem I/O.
 */
import { Node, ts, type SourceFile } from "ts-morph";
import { layerFix, renderDiagnostic } from "./diagnostic-text.js";
import { unwrap } from "./module-references.js";

/** Stable rule id. Part of the baseline key — renaming invalidates entries. */
export const DOM_GLOBAL_RULE = "dom-global-in-domain" as const;

export const DOM_GLOBALS: readonly string[] = [
  "window",
  "document",
  "localStorage",
  "sessionStorage",
  "navigator",
  "indexedDB",
  "XMLHttpRequest",
  "location",
];

export interface DomGlobalViolation {
  rule: typeof DOM_GLOBAL_RULE;
  /** The global's name. One finding per name and file. */
  specifier: string;
  detail: string;
}

const NAMES = new Set(DOM_GLOBALS);

/** Is this identifier the name of something, rather than a use of a variable? */
function isNameOnly(node: ts.Identifier): boolean {
  const parent = node.parent as ts.Node & {
    name?: ts.Node;
    propertyName?: ts.Node;
    label?: ts.Node;
    tagName?: ts.Node;
  };
  // `{ document }` as an expression reads the variable.
  if (ts.isShorthandPropertyAssignment(parent)) return false;
  return (
    parent.name === node ||
    parent.propertyName === node ||
    parent.label === node ||
    // `<location />` is an element, not the variable.
    parent.tagName === node
  );
}

function isInTypePosition(node: ts.Node): boolean {
  for (let at = node; !ts.isSourceFile(at); at = at.parent) {
    if (!ts.isTypeNode(at)) continue;
    // `class A extends window.B` evaluates its operand, and so does `f<T>`.
    // `implements` and an interface's `extends` do not.
    if (!ts.isExpressionWithTypeArguments(at)) return true;
    const clause = at.parent;
    if (
      ts.isHeritageClause(clause) &&
      (clause.token === ts.SyntaxKind.ImplementsKeyword ||
        ts.isInterfaceDeclaration(clause.parent))
    ) {
      return true;
    }
  }
  return false;
}

/** `declare const window: …` states that the global exists; it binds nothing. */
function isAmbient(declaration: Node): boolean {
  return [declaration, ...declaration.getAncestors()].some(
    (n) =>
      (Node.isSourceFile(n) && n.isDeclarationFile()) ||
      (Node.isModifierable(n) && n.hasModifier(ts.SyntaxKind.DeclareKeyword)),
  );
}

/** Does the file, or a script the project loads, bind this name to its own value? */
function isBound(file: SourceFile, identifier: ts.Identifier): boolean {
  const name = file.getDescendantAtPos(identifier.getStart(file.compilerNode));
  const parent = name?.getParent();
  const symbol = Node.isShorthandPropertyAssignment(parent)
    ? parent.getValueSymbol()
    : name?.getSymbol();
  // In a file without imports or exports a top-level name shares the global
  // scope, and the symbol may be the DOM's; the file's own declaration counts.
  const topLevel = [
    file.getVariableDeclaration(identifier.text),
    file.getFunction(identifier.text),
    file.getClass(identifier.text),
  ];
  return [...(symbol?.getDeclarations() ?? []), ...topLevel].some(
    (d) => d !== undefined && !isAmbient(d),
  );
}

/** `globalThis`, through parentheses and `as`, unless the file binds the name. */
function isGlobalThis(file: SourceFile, node: ts.Expression): boolean {
  const inner = unwrap(node);
  return (
    ts.isIdentifier(inner) &&
    inner.text === "globalThis" &&
    !isInTypePosition(inner) &&
    !isBound(file, inner)
  );
}

/** The names a node takes from the global object. */
function namesUsedAt(file: SourceFile, node: ts.Node): string[] {
  if (ts.isIdentifier(node)) {
    return NAMES.has(node.text) &&
      !isNameOnly(node) &&
      !isInTypePosition(node) &&
      !isBound(file, node)
      ? [node.text]
      : [];
  }
  if (ts.isPropertyAccessExpression(node)) {
    return NAMES.has(node.name.text) && isGlobalThis(file, node.expression)
      ? [node.name.text]
      : [];
  }
  if (ts.isElementAccessExpression(node)) {
    const key = unwrap(node.argumentExpression);
    return ts.isStringLiteralLike(key) &&
      NAMES.has(key.text) &&
      isGlobalThis(file, node.expression)
      ? [key.text]
      : [];
  }
  return destructuredNames(file, node).filter((name) => NAMES.has(name));
}

/**
 * The keys a destructuring takes from `globalThis`: in a variable, a parameter
 * or a binding default, and in an assignment.
 */
function destructuredNames(file: SourceFile, node: ts.Node): string[] {
  let keys: (ts.Node | undefined)[] = [];
  if (
    (ts.isVariableDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isBindingElement(node)) &&
    ts.isObjectBindingPattern(node.name) &&
    node.initializer &&
    isGlobalThis(file, node.initializer)
  ) {
    keys = node.name.elements
      .filter((element) => !element.dotDotDotToken)
      .map((element) => element.propertyName ?? element.name);
  }
  // `({ document: d } = globalThis)`
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isObjectLiteralExpression(node.left) &&
    isGlobalThis(file, node.right)
  ) {
    keys = node.left.properties.map((property) => property.name);
  }
  return keys.flatMap((key) =>
    key && (ts.isIdentifier(key) || ts.isStringLiteral(key)) ? [key.text] : [],
  );
}

/** One finding per global a file uses, in order of first use. */
export function checkDomGlobals(file: SourceFile): DomGlobalViolation[] {
  const source = file.compilerNode;
  const lines = new Map<string, Set<number>>();
  const visit = (node: ts.Node): void => {
    for (const name of namesUsedAt(file, node)) {
      const at = source.getLineAndCharacterOfPosition(node.getStart(source));
      lines.set(name, (lines.get(name) ?? new Set()).add(at.line + 1));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  return [...lines].map(([name, used]) => ({
    rule: DOM_GLOBAL_RULE,
    specifier: name,
    detail: renderDiagnostic({
      found: `Browser global '${name}' used in the domain layer (line ${[...used].join(", ")}).`,
      allowed: "browser globals in infrastructure and presentation only.",
      fix: layerFix("domain", `'${name}'`),
    }),
  }));
}
