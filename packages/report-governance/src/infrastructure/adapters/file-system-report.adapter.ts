import { constants } from "node:fs";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { FeatureReport } from "../../domain/index.js";
import type { FeatureId } from "../../domain/value-objects/feature-id.js";
import type { ReportRepositoryPort } from "../../application/ports/out/report-repository.port.js";
import type { Result } from "@hexagen/shared";
import {
  createFeatureId,
  featureIdValue,
} from "../../domain/value-objects/feature-id.js";
import {
  isReportPhase,
  type ReportPhase,
} from "../../domain/value-objects/report-phase.js";
import {
  DamagedFeatureReportError,
  FeatureReportExistsError,
  ReportPersistenceError,
} from "../../domain/index.js";
import { isFeatureReport } from "./report-shape.js";

const REPORTS_DIR = ".reports";
const MANIFEST_FILE = "manifest.json";
const REPORT_FILE = "report.md";

/** The file a feature's manifest is written to, relative to the project root. */
export const reportManifestPath = (featureId: FeatureId): string =>
  `${REPORTS_DIR}/${featureIdValue(featureId)}/${MANIFEST_FILE}`;

/** The file a phase report is appended to, relative to the project root. */
export const phaseReportPath = (
  featureId: FeatureId,
  phase: ReportPhase,
): string =>
  `${REPORTS_DIR}/${featureIdValue(featureId)}/${phase}/${REPORT_FILE}`;

// Never write through a link at the file itself (0 where the flag is absent).
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const OVERWRITE =
  constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NO_FOLLOW;
const APPEND =
  constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | NO_FOLLOW;

export class FileSystemReportAdapter implements ReportRepositoryPort {
  async create(
    report: FeatureReport,
    projectRoot: string,
  ): Promise<Result<void>> {
    return this.writeManifest("create", report, projectRoot, "wx");
  }

  async save(
    report: FeatureReport,
    projectRoot: string,
  ): Promise<Result<void>> {
    return this.writeManifest("save", report, projectRoot, OVERWRITE);
  }

  async load(
    featureId: FeatureId,
    projectRoot: string,
  ): Promise<Result<FeatureReport | null>> {
    let manifestPath = projectRoot;
    try {
      manifestPath = await this.resolveInReports(
        projectRoot,
        featureId,
        MANIFEST_FILE,
      );
      const data = await readFile(manifestPath, "utf-8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        parsed = undefined;
      }
      if (!isFeatureReport(parsed, featureIdValue(featureId))) {
        return {
          success: false,
          error: new DamagedFeatureReportError(manifestPath),
        };
      }
      return { success: true, value: parsed };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        return { success: true, value: null };
      }
      return {
        success: false,
        error: new ReportPersistenceError("load", manifestPath, e as Error),
      };
    }
  }

  async appendPhaseReport(
    featureId: FeatureId,
    phase: string,
    content: string,
    projectRoot: string,
  ): Promise<Result<void>> {
    let reportPath = projectRoot;
    try {
      if (!isReportPhase(phase)) {
        throw new Error(`unknown report phase '${phase}'`);
      }
      reportPath = await this.prepare(
        projectRoot,
        featureId,
        phase,
        REPORT_FILE,
      );
      await writeFile(reportPath, content, { encoding: "utf-8", flag: APPEND });
      return { success: true, value: undefined };
    } catch (e) {
      return {
        success: false,
        error: new ReportPersistenceError(
          "appendPhaseReport",
          reportPath,
          e as Error,
        ),
      };
    }
  }

  private async writeManifest(
    operation: "create" | "save",
    report: FeatureReport,
    projectRoot: string,
    flag: string | number,
  ): Promise<Result<void>> {
    let manifestPath = projectRoot;
    try {
      manifestPath = await this.prepare(projectRoot, report.id, MANIFEST_FILE);
      await writeFile(manifestPath, JSON.stringify(report, null, 2), {
        encoding: "utf-8",
        flag,
      });
      return { success: true, value: undefined };
    } catch (e) {
      if (
        operation === "create" &&
        (e as NodeJS.ErrnoException).code === "EEXIST"
      ) {
        return {
          success: false,
          error: new FeatureReportExistsError(featureIdValue(report.id)),
        };
      }
      return {
        success: false,
        error: new ReportPersistenceError(operation, manifestPath, e as Error),
      };
    }
  }

  /** The path of a file to write, with its folder made and checked again. */
  private async prepare(
    projectRoot: string,
    featureId: FeatureId,
    ...rest: string[]
  ): Promise<string> {
    const file = await this.resolveInReports(projectRoot, featureId, ...rest);
    await mkdir(dirname(file), { recursive: true });
    return this.resolveInReports(projectRoot, featureId, ...rest);
  }

  /**
   * The one place a report path is built. It is under the real
   * `<root>/.reports/`, and no part of it below the root is a link.
   */
  private async resolveInReports(
    projectRoot: string,
    featureId: FeatureId,
    ...rest: string[]
  ): Promise<string> {
    const root = await realpath(projectRoot);
    const id = createFeatureId(featureIdValue(featureId));
    const reports = join(root, REPORTS_DIR);
    const target = join(reports, featureIdValue(id), ...rest);
    if (!target.startsWith(`${reports}${sep}`)) {
      throw new Error("path is outside the reports folder");
    }
    let current = root;
    for (const part of relative(root, target).split(sep)) {
      current = join(current, part);
      const stats = await lstat(current).catch((error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      });
      if (stats === null) break;
      if (stats.isSymbolicLink()) {
        throw new Error("a link in the reports folder is not followed");
      }
    }
    return target;
  }
}
