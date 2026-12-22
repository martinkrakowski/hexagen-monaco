/**
 * Every rule id the arch-linter can put on a finding, read from its source.
 *
 * There is no rule registry to import: ids are literals at the places that build
 * a `ViolationRecord`. This walks those places with the type checker instead of
 * searching for text, so an id counts only when it reaches a finding, and an id
 * that arrives through a union type (`LayerPurityRule`) counts once per member.
 *
 * An id that cannot be resolved to string literals THROWS. Skipping it would
 * make a rule invisible to the one test whose job is to notice new rules.
 */
import path from "node:path";
import {
  Node,
  Project,
  SyntaxKind,
  type Expression,
  type ParameterDeclaration,
  type Type,
} from "ts-morph";

const FINDING_TYPE = "ViolationRecord";
/** Types whose `rule` was already decided where the finding was built. */
const RECORD_TYPES = new Set([FINDING_TYPE, "BaselineEntry"]);

function literalMembers(type: Type): string[] | null {
  const members = type.isUnion() ? type.getUnionTypes() : [type];
  const values: string[] = [];
  for (const member of members) {
    if (!member.isStringLiteral()) return null;
    values.push(member.getLiteralValueOrThrow() as string);
  }
  return values;
}

function where(node: Node): string {
  return `${path.basename(node.getSourceFile().getFilePath())}:${node.getStartLineNumber()}`;
}

/** The arguments passed for `parameter` at every call of its function. */
function argumentsFor(parameter: ParameterDeclaration): Expression[] {
  const fn = parameter.getParent();
  const position = Node.isParametered(fn)
    ? fn.getParameters().indexOf(parameter)
    : -1;
  const holder = fn.getParent();
  const named =
    holder && Node.isVariableDeclaration(holder)
      ? holder
      : Node.isFunctionDeclaration(fn)
        ? fn
        : null;
  if (!named || position < 0) {
    throw new Error(
      `${where(parameter)}: cannot find the callers of this rule id`,
    );
  }
  const args = named.findReferencesAsNodes().flatMap((reference) => {
    const call = reference.getParent();
    if (!Node.isCallExpression(call) || call.getExpression() !== reference) {
      return [];
    }
    const argument = call.getArguments()[position];
    return Node.isExpression(argument) ? [argument] : [];
  });
  if (args.length === 0) {
    throw new Error(`${where(parameter)}: no caller passes this rule id`);
  }
  return args;
}

function ruleIdsOf(expression: Expression): string[] {
  const literals = literalMembers(expression.getType());
  if (literals) return literals;
  // `{ rule: finding.rule }` copies the id of a finding built elsewhere.
  if (
    Node.isPropertyAccessExpression(expression) &&
    RECORD_TYPES.has(
      expression.getExpression().getType().getSymbol()?.getName() ?? "",
    )
  ) {
    return [];
  }
  if (Node.isIdentifier(expression)) {
    const parameter = expression
      .getDefinitionNodes()
      .find((node) => Node.isParameterDeclaration(node));
    if (parameter && Node.isParameterDeclaration(parameter)) {
      return argumentsFor(parameter).flatMap(ruleIdsOf);
    }
  }
  throw new Error(
    `${where(expression)}: the rule id '${expression.getText()}' does not resolve to string literals. Give it a literal (or literal-union) type so planted-violations.test.ts can see the rule.`,
  );
}

export function emittedRuleIds(packageDir: string): string[] {
  const project = new Project({
    tsConfigFilePath: path.join(packageDir, "tsconfig.json"),
    skipAddingFilesFromTsConfig: true,
  });
  project.addSourceFilesAtPaths(`${path.join(packageDir, "src")}/**/*.ts`);
  const ids = new Set<string>();
  for (const file of project.getSourceFiles()) {
    if (file.getFilePath().includes("/node_modules/")) continue;
    for (const literal of file.getDescendantsOfKind(
      SyntaxKind.ObjectLiteralExpression,
    )) {
      if (
        literal.getContextualType()?.getSymbol()?.getName() !== FINDING_TYPE
      ) {
        continue;
      }
      const property = literal.getProperty("rule");
      // `{ ...finding, file }` copies an existing finding and names no rule.
      if (!property) continue;
      const value = Node.isPropertyAssignment(property)
        ? property.getInitializerOrThrow()
        : Node.isShorthandPropertyAssignment(property)
          ? property.getNameNode()
          : null;
      if (!value) {
        throw new Error(`${where(property)}: unsupported 'rule' property form`);
      }
      for (const id of ruleIdsOf(value)) ids.add(id);
    }
  }
  return [...ids].sort();
}
