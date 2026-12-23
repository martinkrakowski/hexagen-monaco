import { Project, type FileSystemHost, type SourceFile } from "ts-morph";
import path from "node:path";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import yaml from "js-yaml";
import { ok, err, type Result } from "../../domain/result.js";
import type { Manifest } from "../../types/manifest.js";
import type { ChangeRecorder } from "../change-recorder.js";

export function toKebabCase(str: string): string {
  return str
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();
}

export async function updateImports(
  sourceFile: SourceFile,
  oldName: string,
  newName: string,
): Promise<boolean> {
  let modified = false;

  const imports = sourceFile.getImportDeclarations();
  for (const importDecl of imports) {
    const namedImports = importDecl.getNamedImports();
    for (const namedImport of namedImports) {
      if (namedImport.getName() === oldName) {
        namedImport.setName(newName);
        modified = true;
      }
    }

    const moduleSpecifier = importDecl.getModuleSpecifierValue();
    const oldKebab = toKebabCase(oldName);
    const newKebab = toKebabCase(newName);
    if (moduleSpecifier.includes(oldKebab)) {
      const newModuleSpecifier = moduleSpecifier.replace(oldKebab, newKebab);
      importDecl.setModuleSpecifier(newModuleSpecifier);
      modified = true;
    }
  }

  return modified;
}

export async function updateBarrelExport(
  sourceFile: SourceFile,
  oldName: string,
  newName: string,
): Promise<boolean> {
  let modified = false;

  const exports = sourceFile.getExportDeclarations();
  for (const exportDecl of exports) {
    const moduleSpecifier = exportDecl.getModuleSpecifierValue();
    if (moduleSpecifier) {
      const oldKebab = toKebabCase(oldName);
      const newKebab = toKebabCase(newName);
      if (moduleSpecifier.includes(oldKebab)) {
        const newModuleSpecifier = moduleSpecifier.replace(oldKebab, newKebab);
        exportDecl.setModuleSpecifier(newModuleSpecifier);
        modified = true;
      }
    }

    const namedExports = exportDecl.getNamedExports();
    for (const namedExport of namedExports) {
      if (namedExport.getName() === oldName) {
        namedExport.setName(newName);
        modified = true;
      }
    }
  }

  return modified;
}

/** How many leading arguments of each host call name a file it changes. */
const WRITTEN_PATHS: Partial<Record<keyof FileSystemHost, number>> = {
  writeFile: 1,
  writeFileSync: 1,
  delete: 1,
  deleteSync: 1,
  move: 2,
  moveSync: 2,
};

const recorders = new WeakMap<Project, { recorder?: ChangeRecorder }>();

/**
 * A ts-morph project whose writes go through a capture. `save` also writes
 * files that `getSourceFiles` does not list (those reached through an
 * import), so the file system is the one place that sees every write.
 */
export function createProject(): Project {
  const slot: { recorder?: ChangeRecorder } = {};
  const disk = new Project().getFileSystem();
  const fileSystem = new Proxy(disk, {
    get(target, property) {
      const member = Reflect.get(target, property);
      if (typeof member !== "function") return member;
      const paths = WRITTEN_PATHS[property as keyof FileSystemHost] ?? 0;
      return (...args: unknown[]) => {
        for (const filePath of args.slice(0, paths)) {
          slot.recorder?.capture(filePath as string);
        }
        return member.apply(target, args);
      };
    },
  });
  const project = new Project({
    fileSystem,
    skipAddingFilesFromTsConfig: true,
    compilerOptions: {
      target: 99, // ESNext
      module: 99, // ESNext
      moduleResolution: 100, // Bundler
    },
  });
  recorders.set(project, slot);
  return project;
}

/**
 * Save every ts-morph change, capturing each file as it is written. Saves
 * synchronously: a refused write then leaves no other write in flight.
 */
export function saveProject(project: Project, recorder: ChangeRecorder): void {
  const slot = recorders.get(project);
  if (!slot) throw new Error("The project was not made by createProject");
  slot.recorder = recorder;
  project.saveSync();
}

/** Move a source file; a file already at the new path fails the rename. */
export async function moveSourceFile(
  sourceFile: SourceFile,
  newFilePath: string,
): Promise<void> {
  if (existsSync(newFilePath)) {
    throw new Error(`Cannot rename onto an existing file: ${newFilePath}`);
  }
  await sourceFile.move(newFilePath);
}

export async function updateManifestEntry(
  workspaceRoot: string,
  updateFn: (manifest: Manifest) => void,
  recorder: ChangeRecorder,
): Promise<Result<void, Error>> {
  try {
    const manifestPath = path.join(
      workspaceRoot,
      ".architecture/manifest.yaml",
    );
    const content = await fs.readFile(manifestPath, "utf-8");
    const manifest = yaml.load(content) as Manifest;

    updateFn(manifest);
    recorder.capture(manifestPath);

    const updatedContent = yaml.dump(manifest, { indent: 2 });
    await fs.writeFile(manifestPath, updatedContent, "utf-8");

    return ok(undefined);
  } catch (error) {
    return err(error as Error);
  }
}
