// port-analyzer.ts – TypeScript AST analysis for port method signature extraction
// Part of Phase 1: Agent-Friendly Scaffolding
//
// This module uses ts-morph to:
// 1. Parse port interface files
// 2. Extract method signatures with full type information
// 3. Extract import statements for type dependencies
// 4. Generate implementation scaffolds with proper signatures

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  Project,
  InterfaceDeclaration,
  MethodSignature,
  ImportDeclaration,
  ts,
} from "ts-morph";

/** The names a module's top-level statements export (`export *` would carry). */
export function exportedNames(source: string): Set<string> {
  const names = new Set<string>();
  const file = ts.createSourceFile("stub.ts", source, ts.ScriptTarget.Latest);
  for (const node of file.statements) {
    if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      if (clause && ts.isNamedExports(clause)) {
        clause.elements.forEach((e) => names.add(e.name.text));
      }
      continue;
    }
    const flags = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
    if (
      !flags?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
      flags.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
    ) {
      continue;
    }
    if (ts.isVariableStatement(node)) {
      for (const d of node.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) names.add(d.name.text);
      }
    } else {
      const { name } = node as { name?: ts.Node };
      if (name && ts.isIdentifier(name)) names.add(name.text);
    }
  }
  return names;
}

/**
 * Module specifier for importing `toFile` from `fromFile`, as an ESM-style
 * relative path with a `.js` extension (e.g. an adapter in
 * `infrastructure/adapters/` importing its port in `application/ports/out/`
 * yields `../../application/ports/out/x.out-port.js`). Used so a generated
 * adapter/use-case can import the port interface it implements.
 */
export function relativeImportSpecifier(
  fromFile: string,
  toFile: string,
): string {
  let rel = path
    .relative(path.dirname(fromFile), toFile)
    .split(path.sep)
    .join("/")
    .replace(/\.tsx?$/, ".js");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

/**
 * Rewrite a module specifier copied from `fromFile` so it still resolves from
 * `toFile`. Bare/package specifiers (not starting with `.`) pass through; only
 * RELATIVE ones are recomputed — a port's own `./dto.js` import is correct from
 * the port's directory but breaks once copied verbatim into a generated
 * adapter/use-case that lives in a different directory (#251 review).
 */
export function rewriteRelativeSpecifier(
  specifier: string,
  fromFile: string,
  toFile: string,
): string {
  if (!specifier.startsWith(".")) return specifier;
  const absolute = path.resolve(path.dirname(fromFile), specifier);
  let rel = path
    .relative(path.dirname(toFile), absolute)
    .split(path.sep)
    .join("/");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

/**
 * Reserved words that cannot be used as a bare parameter identifier. A manifest
 * port normalizing to e.g. `Class`/`New`/`Interface` would otherwise yield
 * `private readonly class: ...` (TS1212). Used by safeParamName.
 */
const RESERVED_IDENTIFIERS = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "implements",
  "interface",
  "package",
  "private",
  "protected",
  "public",
  "await",
]);

/** Make a derived constructor parameter name a valid, non-reserved identifier. */
function safeParamName(name: string): string {
  const candidate = name.length === 0 ? "dep" : name;
  return RESERVED_IDENTIFIERS.has(candidate) ? `${candidate}_` : candidate;
}

/**
 * Represents a method signature extracted from a port interface
 */
export interface PortMethodSignature {
  name: string;
  parameters: Array<{
    name: string;
    type: string;
    isOptional: boolean;
  }>;
  returnType: string;
  isAsync: boolean;
  documentation?: string;
}

/**
 * Represents an import statement needed for types
 */
export interface TypeImport {
  moduleSpecifier: string;
  namedImports: string[];
  isTypeOnly: boolean;
}

/**
 * Result of analyzing a port file
 */
export interface PortAnalysisResult {
  interfaceName: string;
  methods: PortMethodSignature[];
  imports: TypeImport[];
  filePath: string;
}

/**
 * Per-run memo of analyzePortFile keyed by the resolved absolute path plus the
 * SHA-256 of the file's current content (issue #907). A real (non-dry) sync
 * writes port files during the run and later passes re-analyze them, so a
 * path-only key would serve stale results — content participates in the key,
 * so a rewrite is seen as a fresh file. The memo lives in module memory for
 * the lifetime of the process (one `sync` invocation) and never leaks across
 * processes.
 */
const analysisMemo = new Map<string, PortAnalysisResult | null>();

/** Test/run boundary: forget the memo (issue #907). */
export function resetPortAnalysisMemo(): void {
  analysisMemo.clear();
}

/**
 * Analyze a port interface file and extract method signatures and imports
 *
 * @param portFilePath - Absolute path to the port interface file
 * @returns Analysis result with methods and imports, or null if file doesn't exist
 */
export function analyzePortFile(
  portFilePath: string,
): PortAnalysisResult | null {
  const absolute = path.resolve(portFilePath);
  // Read the file on every call: a missing or unreadable file returns the
  // uncached contract (`null`) and is never memoized.
  let contents: string;
  try {
    contents = fs.readFileSync(absolute, "utf8");
  } catch {
    return null;
  }
  return analyzePortSource(absolute, contents);
}

/**
 * {@link analyzePortFile} for source that is not on disk yet; `portFilePath` is
 * where it will be written.
 */
export function analyzePortSource(
  portFilePath: string,
  contents: string,
): PortAnalysisResult | null {
  const absolute = path.resolve(portFilePath);
  const fingerprint = createHash("sha256").update(contents).digest("hex");
  const key = `${absolute}:${fingerprint}`;
  if (analysisMemo.has(key)) {
    return analysisMemo.get(key) ?? null;
  }
  const result = analyzePortFileUncached(absolute, contents);
  analysisMemo.set(key, result);
  return result;
}

function analyzePortFileUncached(
  portFilePath: string,
  contents: string,
): PortAnalysisResult | null {
  try {
    // Create a ts-morph project for analysis — one fresh Project per memo
    // miss. Projects are never shared (issue #907); the savings come from memo hits.
    const project = new Project({
      skipAddingFilesFromTsConfig: true,
      compilerOptions: {
        target: 99, // ESNext
        module: 99, // ESNext
      },
    });

    // Add the port file to the project
    const sourceFile = project.createSourceFile(portFilePath, contents, {
      overwrite: true,
    });

    // Find the first exported interface (port interfaces are always exported)
    const interfaces = sourceFile.getInterfaces().filter((i) => i.isExported());

    if (interfaces.length === 0) {
      return null;
    }

    const portInterface = interfaces[0];
    const interfaceName = portInterface.getName();

    // Extract method signatures
    const methods = extractMethodSignatures(portInterface);

    // Extract import statements
    const imports = extractImports(sourceFile.getImportDeclarations());

    return {
      interfaceName,
      methods,
      imports,
      filePath: portFilePath,
    };
  } catch {
    // File doesn't exist or can't be parsed
    return null;
  }
}

/**
 * Extract method signatures from an interface declaration
 */
function extractMethodSignatures(
  interfaceDecl: InterfaceDeclaration,
): PortMethodSignature[] {
  const methods: PortMethodSignature[] = [];

  for (const member of interfaceDecl.getMembers()) {
    if (member instanceof MethodSignature) {
      const method = member as MethodSignature;

      // Extract parameters
      const parameters = method.getParameters().map((param) => ({
        name: param.getName(),
        type: param.getType().getText(),
        isOptional: param.isOptional(),
      }));

      // Extract return type
      const returnType = method.getReturnType().getText();

      // Check if method is async (returns Promise)
      const isAsync = returnType.startsWith("Promise<");

      // Extract JSDoc documentation if present
      const jsDocs = method.getJsDocs();
      const documentation =
        jsDocs.length > 0 ? jsDocs[0].getDescription().trim() : undefined;

      methods.push({
        name: method.getName(),
        parameters,
        returnType,
        isAsync,
        documentation,
      });
    }
  }

  return methods;
}

/**
 * Extract import statements from a source file
 */
function extractImports(importDecls: ImportDeclaration[]): TypeImport[] {
  const imports: TypeImport[] = [];

  for (const importDecl of importDecls) {
    const moduleSpecifier = importDecl.getModuleSpecifierValue();
    const isTypeOnly = importDecl.isTypeOnly();

    // Extract named imports
    const namedImports: string[] = [];
    const namedImportNodes = importDecl.getNamedImports();

    for (const namedImport of namedImportNodes) {
      namedImports.push(namedImport.getName());
    }

    if (namedImports.length > 0) {
      imports.push({
        moduleSpecifier,
        namedImports,
        isTypeOnly,
      });
    }
  }

  return imports;
}

/**
 * Generate an adapter implementation scaffold from port analysis
 *
 * @param analysis - Port analysis result
 * @param adapterName - Name of the adapter class
 * @returns TypeScript code for the adapter implementation
 */
export function generateAdapterFromPort(
  analysis: PortAnalysisResult,
  adapterName: string,
  portImportSpecifier?: string,
  outputFilePath?: string,
): string {
  const { interfaceName, methods, imports } = analysis;

  // The adapter `implements ${interfaceName}`, so it must import that interface.
  // The caller passes the port's module specifier as seen from the adapter file
  // (this function doesn't know where the adapter will be written). Without it the
  // generated adapter references an undefined name and fails to typecheck.
  const portImport = portImportSpecifier
    ? `import type { ${interfaceName} } from '${portImportSpecifier}';`
    : "";

  // Generate import statements (port interface first, then the port's own type
  // imports — relative specifiers rewritten to the adapter's location, see #251).
  const importStatements = [
    portImport,
    ...imports.map((imp) => {
      const specifier = outputFilePath
        ? rewriteRelativeSpecifier(
            imp.moduleSpecifier,
            analysis.filePath,
            outputFilePath,
          )
        : imp.moduleSpecifier;
      const typeOnly = imp.isTypeOnly ? "type " : "";
      const names = imp.namedImports.join(", ");
      return `import ${typeOnly}{ ${names} } from '${specifier}';`;
    }),
  ]
    .filter(Boolean)
    .join("\n");

  // Generate method implementations
  const methodImpls = methods
    .map((method) => {
      const params = method.parameters
        .map((p) => `${p.name}${p.isOptional ? "?" : ""}: ${p.type}`)
        .join(", ");

      const asyncKeyword = method.isAsync ? "async " : "";
      const doc = method.documentation
        ? `  /**\n   * ${method.documentation}\n   */\n`
        : "";

      return `${doc}  ${asyncKeyword}${method.name}(${params}): ${method.returnType} {
    // TODO: Implement ${method.name}
    throw new Error('Not implemented: ${method.name}');
  }`;
    })
    .join("\n\n");

  return `// @generated adapter stub — edit freely
/**
 * ${adapterName} implements ${interfaceName}
 *
 * This adapter was generated from the port interface.
 * Replace TODO implementations with actual logic.
 */

${importStatements}

export class ${adapterName} implements ${interfaceName} {
${methodImpls}
}
`;
}

/**
 * A single out-port dependency injected into a use-case's constructor. The
 * caller pre-resolves these from the manifest + naming conventions because the
 * out-port stub files may not exist yet when the use-case is emitted (use_cases
 * are emitted before ports.out) — so they can't be analyzed from disk here.
 */
export interface UseCaseOutPort {
  /** The out-port interface type, e.g. `OrderRepoPort`. */
  interfaceName: string;
  /** The constructor parameter name, e.g. `orderRepo`. */
  paramName: string;
  /** ESM relative specifier to the out-port, e.g. `../ports/out/OrderRepo.out-port.js`. */
  importSpecifier: string;
}

/**
 * Generate a use case implementation scaffold from port analysis
 *
 * @param analysis - Port analysis result (the in-port the use-case fulfils)
 * @param useCaseName - Name of the use case class
 * @param outPorts - Resolved out-port dependencies (interface + import + param name)
 * @param portImportSpecifier - Module specifier for the in-port interface, as seen
 *   from the use-case file (so `implements <interfaceName>` resolves)
 * @param outputFilePath - Absolute path the use-case will be written to (used to
 *   rewrite the in-port's own relative imports so they resolve from here)
 * @returns TypeScript code for the use case implementation
 */
export function generateUseCaseFromPort(
  analysis: PortAnalysisResult,
  useCaseName: string,
  outPorts: UseCaseOutPort[],
  portImportSpecifier?: string,
  outputFilePath?: string,
): string {
  const { interfaceName, methods, imports } = analysis;

  // Build imports + constructor params with collision-safe local names (#248,
  // #251 review). The use-case `implements ${interfaceName}` (its in-port) and
  // injects out-ports by their resolved interface — but an out-port interface can
  // share a name with the in-port (or another out-port) while coming from a
  // different module, two manifest out-ports can resolve to the same dependency,
  // and derived param names can collide or hit a reserved word.
  const importLines: string[] = [];
  const taken = new Set<string>(); // local names already bound in this file

  // Import `name` from `specifier`, aliasing only on a genuine cross-module clash;
  // returns the local name to USE in type position.
  const importType = (name: string, specifier: string): string => {
    let local = name;
    let n = 2;
    while (taken.has(local)) local = `${name}_${n++}`;
    taken.add(local);
    importLines.push(
      local === name
        ? `import type { ${name} } from '${specifier}';`
        : `import type { ${name} as ${local} } from '${specifier}';`,
    );
    return local;
  };

  // 1. The in-port interface the use-case implements (registered first, so any
  //    out-port that shares its name is aliased against it).
  const implementsName = portImportSpecifier
    ? importType(interfaceName, portImportSpecifier)
    : interfaceName;

  // 2. Out-port deps: collapse exact-duplicate deps (same interface + module) to
  //    one import + one param, alias name clashes, keep params unique + valid.
  const seenDeps = new Map<string, string>(); // `${interface}|${specifier}` -> local type
  const usedParams = new Set<string>();
  const constructorEntries: string[] = [];
  for (const p of outPorts) {
    const depKey = `${p.interfaceName}|${p.importSpecifier}`;
    if (seenDeps.has(depKey)) continue; // duplicate dependency — one param suffices
    const localType = importType(p.interfaceName, p.importSpecifier);
    seenDeps.set(depKey, localType);

    let param = safeParamName(p.paramName);
    const paramBase = param;
    let n = 2;
    while (usedParams.has(param)) param = `${paramBase}${n++}`;
    usedParams.add(param);
    constructorEntries.push(`private readonly ${param}: ${localType}`);
  }

  // 3. The in-port's own type imports (relative specifiers rewritten to here).
  for (const imp of imports) {
    const specifier = outputFilePath
      ? rewriteRelativeSpecifier(
          imp.moduleSpecifier,
          analysis.filePath,
          outputFilePath,
        )
      : imp.moduleSpecifier;
    const typeOnly = imp.isTypeOnly ? "type " : "";
    const line = `import ${typeOnly}{ ${imp.namedImports.join(", ")} } from '${specifier}';`;
    if (!importLines.includes(line)) importLines.push(line);
  }

  const importStatements = importLines.join("\n");
  const constructorParams = constructorEntries.join(",\n    ");

  // Generate method implementations
  const methodImpls = methods
    .map((method) => {
      const params = method.parameters
        .map((p) => `${p.name}${p.isOptional ? "?" : ""}: ${p.type}`)
        .join(", ");

      const asyncKeyword = method.isAsync ? "async " : "";
      const doc = method.documentation
        ? `  /**\n   * ${method.documentation}\n   */\n`
        : "";

      return `${doc}  ${asyncKeyword}${method.name}(${params}): ${method.returnType} {
    // TODO: Implement ${method.name}
    throw new Error('Not implemented: ${method.name}');
  }`;
    })
    .join("\n\n");

  const constructorBlock =
    constructorEntries.length > 0
      ? `  constructor(
    ${constructorParams}
  ) {}`
      : "";

  return `// @generated use-case stub — edit freely
/**
 * ${useCaseName} implements ${implementsName}
 *
 * This use case was generated from the port interface.
 * Replace TODO implementations with actual business logic.
 */

${importStatements}

export class ${useCaseName} implements ${implementsName} {
${constructorBlock}

${methodImpls}
}
`;
}

// Made with Bob
