import { describe, it } from "vitest";
import assert from "node:assert/strict";

import { Project } from "ts-morph";
import {
  isFileUnderModule,
  isProjectSource,
} from "../src/module-file-scope.js";

/**
 * These cases run identically on every host: the Windows-shaped inputs are
 * written literally rather than derived from `process.platform`, so the
 * regression is covered on the ubuntu leg too.
 */
describe("isFileUnderModule", () => {
  it("matches a ts-morph (forward-slash) file against a WINDOWS native module path", () => {
    // The production defect: hexagen-lint scanned zero files on Windows and
    // exited 2 ("NOTHING WAS CHECKED") for every module.
    assert.equal(
      isFileUnderModule(
        "C:/Users/runneradmin/AppData/Local/Temp/x/packages/billing/src/domain/price.ts",
        "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\x\\packages\\billing",
      ),
      true,
    );
  });

  it("matches on POSIX, where both sides already agree", () => {
    assert.equal(
      isFileUnderModule(
        "/repo/packages/billing/src/x.ts",
        "/repo/packages/billing",
      ),
      true,
    );
  });

  it("matches the module directory itself", () => {
    assert.equal(
      isFileUnderModule(
        "C:/repo/packages/billing",
        "C:\\repo\\packages\\billing",
      ),
      true,
    );
  });

  it("keeps the separator boundary: 'ui' must not match 'ui-projection-compiler'", () => {
    assert.equal(
      isFileUnderModule(
        "C:/repo/packages/ui-projection-compiler/src/x.ts",
        "C:\\repo\\packages\\ui",
      ),
      false,
    );
    assert.equal(
      isFileUnderModule(
        "/repo/packages/ui-projection-compiler/src/x.ts",
        "/repo/packages/ui",
      ),
      false,
    );
  });

  it("tolerates a trailing separator on the module path", () => {
    assert.equal(
      isFileUnderModule(
        "C:/repo/packages/billing/src/x.ts",
        "C:\\repo\\packages\\billing\\",
      ),
      true,
    );
  });

  it("does not match a sibling module", () => {
    assert.equal(
      isFileUnderModule(
        "C:/repo/packages/orders/src/x.ts",
        "C:\\repo\\packages\\billing",
      ),
      false,
    );
  });
});

describe("isProjectSource", () => {
  // Real source files, created from paths as Windows spells them. ts-morph and
  // the compiler below it hand every path back with forward slashes.
  const source = (filePath: string) =>
    new Project({ useInMemoryFileSystem: true }).createSourceFile(
      filePath,
      "export {};",
    );

  it("does not take a package's source for the project's, also on a backslash path", () => {
    const inPackage = source("C:\\repo\\node_modules\\zod\\index.ts");
    assert.equal(
      inPackage.getFilePath(),
      "C:/repo/node_modules/zod/index.ts",
      "ts-morph no longer normalises separators",
    );
    assert.equal(isProjectSource(inPackage), false);
    // Nor would it if ts-morph stopped doing so.
    assert.equal(
      isProjectSource({
        getFilePath: () =>
          "C:\\repo\\node_modules\\zod\\index.ts" as ReturnType<
            typeof inPackage.getFilePath
          >,
        isDeclarationFile: () => false,
      }),
      false,
    );
  });

  it("takes a source file of the project, not a declaration file or no file", () => {
    assert.equal(
      source("C:\\repo\\packages\\a\\src\\x.ts").getFilePath(),
      "C:/repo/packages/a/src/x.ts",
    );
    assert.equal(isProjectSource(source("C:\\repo\\src\\x.ts")), true);
    assert.equal(isProjectSource(source("/repo/src/x.d.ts")), false);
    assert.equal(isProjectSource(undefined), false);
  });
});
