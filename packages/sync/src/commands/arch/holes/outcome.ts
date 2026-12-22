/**
 * Verdict and rendering for `hexagen arch holes`. Pure. Exit codes follow
 * ADR-0072: 0 ran and nothing is refused, 1 ran and refuses, 2 could not run.
 */
import type { StubKind } from "../../../domain/services/stub-template-resolver.js";
import { CEILING_REL } from "./ceiling.js";
import type { Hole } from "./detect.js";

export const ARCH_HOLES_JSON_SCHEMA_VERSION = 1;

/**
 * `holes` means there are some and nothing asked for them to be refused; it is
 * a listing and exits 0.
 */
export type HolesStatus = "clean" | "holes" | "refused" | "could-not-run";

export interface HolesReport {
  holes: Hole[];
  unmarked: Hole[];
  /** Kinds whose custom template has no `@generated` marker. */
  templatesWithoutMarker: StubKind[];
  filesScanned: number;
  ceiling: number | null;
  baseCeiling: number | null;
}

export interface HolesOutcome {
  status: HolesStatus;
  exitCode: 0 | 1 | 2;
  /** Why it refuses or could not run; null otherwise. */
  reason: string | null;
  strict: boolean;
  /** null only when the command could not run. */
  report: HolesReport | null;
}

export function couldNotRun(reason: string, strict: boolean): HolesOutcome {
  return {
    status: "could-not-run",
    exitCode: 2,
    reason,
    strict,
    report: null,
  };
}

/** `raised` is `ceilingRaised`'s answer; it refuses before any count does. */
export function judgeHoles(
  report: HolesReport,
  strict: boolean,
  raised: string | null,
): HolesOutcome {
  const total = report.holes.length;
  const { ceiling } = report;
  const reason =
    raised ??
    (strict && total > 0
      ? `--strict accepts no unimplemented scaffold, found ${total}`
      : ceiling !== null && total > ceiling
        ? `${total} unimplemented scaffold(s), above the ceiling of ${ceiling} in ${CEILING_REL}`
        : null);
  return {
    status: reason !== null ? "refused" : total > 0 ? "holes" : "clean",
    exitCode: reason !== null ? 1 : 0,
    reason,
    strict,
    report,
  };
}

/** The one stdout line of `--json`. */
export function toHolesJson(outcome: HolesOutcome): string {
  const { report } = outcome;
  return JSON.stringify({
    schemaVersion: ARCH_HOLES_JSON_SCHEMA_VERSION,
    command: "arch holes",
    status: outcome.status,
    exitCode: outcome.exitCode,
    total: report?.holes.length ?? null,
    ceiling: report?.ceiling ?? null,
    baseCeiling: report?.baseCeiling ?? null,
    strict: outcome.strict,
    filesScanned: report?.filesScanned ?? null,
    holes: report?.holes ?? null,
    unmarked: report?.unmarked ?? null,
    templatesWithoutMarker: report?.templatesWithoutMarker ?? null,
    reason: outcome.reason,
  });
}

const KIND_LABEL: Record<StubKind, string> = {
  inPort: "in-port",
  outPort: "out-port",
  adapter: "adapter",
  useCase: "use case",
  entity: "entity",
  valueObject: "value object",
  domainService: "domain service",
};

function holeLine(hole: Hole): string {
  const members = hole.members.length > 0 ? `: ${hole.members.join(", ")}` : "";
  const ports =
    hole.implements.length > 0
      ? ` (implements ${hole.implements.join(", ")})`
      : "";
  return `  ${KIND_LABEL[hole.kind]} ${hole.name}${ports}${members}  ${hole.file}:${hole.line}`;
}

function byContext(holes: readonly Hole[]): string[] {
  const contexts = [...new Set(holes.map((h) => h.context))];
  return contexts.flatMap((context) => {
    const own = holes.filter((h) => h.context === context);
    return [`${context} (${own.length})`, ...own.map(holeLine)];
  });
}

export function renderHoles(outcome: HolesOutcome): string {
  const { report } = outcome;
  if (report === null) {
    return `Could not look for unimplemented scaffolds: ${outcome.reason}`;
  }
  const total = report.holes.length;
  const lines = [
    ...byContext(report.holes),
    `${total} unimplemented scaffold(s); ${report.filesScanned} file(s) read.`,
  ];
  if (report.ceiling !== null) {
    lines.push(
      total < report.ceiling
        ? `Ceiling ${report.ceiling}; it can go down to ${total} (--update-ceiling).`
        : `Ceiling ${report.ceiling}.`,
    );
  }
  if (report.unmarked.length > 0) {
    lines.push(
      `Not counted, no @generated marker, so possibly deliberate (${report.unmarked.length}):`,
      ...report.unmarked.map(holeLine),
    );
  }
  if (report.templatesWithoutMarker.length > 0) {
    lines.push(
      `Not countable: the manifest's stub template for ${report.templatesWithoutMarker
        .map((k) => KIND_LABEL[k])
        .join(", ")} has no @generated comment on top.`,
    );
  }
  if (outcome.reason !== null) lines.push(`Refused: ${outcome.reason}`);
  return lines.join("\n");
}
