// `hexagen ontology plan`: what changes between an older version of the
// ontology and the one in the working tree. The change itself comes from the
// ontology package; this reads the two versions and prints the answer. It
// changes nothing in the project and connects to no database.

import path from "node:path";
import { safeReadBytes } from "../observe/imports/safe-read.js";
import { parseOntologyYaml, refuseSymlinkedPath } from "./config.js";
import { openOntologyWorkspace } from "./generate.js";
import { readOntologyAtRef } from "./plan-ref.js";

type OntologyFileChange = import("./compiler.js").OntologyFileChange;

export const APPLY_POLICIES =
  "Run rls.sql after every push or migration, before the application uses the database.";

const LINK_LOCKS =
  "Adding a link to an existing table rewrites it under an ACCESS EXCLUSIVE lock and takes SHARE ROW EXCLUSIVE on the target; a new junction table locks the tables it points to.";

export interface OntologyPlanOptions {
  root?: string;
  /** Exactly one of the two names the older version. */
  fromRef?: string;
  fromFile?: string;
  json?: boolean;
  /** Clock for the engine's time budget. */
  now?: () => number;
}

export interface OntologyPlanOutcome {
  /** 0 done, 1 the change is refused, 2 could not run. */
  exitCode: 0 | 1 | 2;
  out: string[];
  err: string[];
}

/**
 * One line without control, formatting or line separator characters, its
 * indent kept: a name of the ontology must not forge or recolour a line.
 */
const printable = (text: string): string => {
  const indent = /^ */.exec(text)![0];
  return (
    indent +
    text
      .slice(indent.length)
      .replace(/\s+/g, " ")
      .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "?")
  );
};

/** The engine's JSON on one line, with the characters a terminal reads escaped. */
const compact = (json: string): string =>
  JSON.stringify(JSON.parse(json)).replace(
    /[\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}]/gu,
    (found) =>
      Array.from(
        { length: found.length },
        (_, i) => `\\u${found.charCodeAt(i).toString(16).padStart(4, "0")}`,
      ).join(""),
  );

const stop = (exitCode: 1 | 2, message: string): OntologyPlanOutcome => ({
  exitCode,
  out: [],
  err: [printable(message)],
});

const BY_HAND = `"A change that a push refuses is made by hand" in the README of the sync package`;

type Link = OntologyFileChange["links"][number];
type LinkColumns = Pick<
  Link,
  "tableId" | "columns" | "foreignKeys" | "uniqueIndex"
>;

/** The unique index and the keys of a link. */
const keyLines = (link: LinkColumns): string[] => [
  ...link.foreignKeys.map(
    (key) =>
      `  key ${link.tableId}.${key.column} -> ${key.references} (${key.name})`,
  ),
  ...(link.uniqueIndex ? [`  unique index ${link.uniqueIndex}`] : []),
];

/**
 * The lines of renamed links and of swaps of a property and a link. The
 * migration SQL drops and adds what they name.
 */
function keptLines(change: OntologyFileChange): string[] {
  return change.kept.flatMap((item) => {
    if (item.kind === "renamed_link") {
      const { from, to } = item;
      // Only a many-to-many link has two columns and a table of its own.
      const lost =
        to.columns.length > 2 ? "creates the table" : "adds its columns";
      const index =
        from.uniqueIndex === to.uniqueIndex
          ? []
          : [
              ...(to.uniqueIndex
                ? [`  add unique index ${to.uniqueIndex}`]
                : []),
              ...(from.uniqueIndex
                ? [`  drop unique index ${from.uniqueIndex}`]
                : []),
            ];
      return [
        `rename link ${from.link} -> ${to.link}: table ${to.tableId}; the migration SQL drops and ${lost}`,
        ...index,
      ];
    }
    const { column, link } = item;
    const named = `${link.tableId}.${column}`;
    const lost = "the migration SQL drops and adds it";
    return item.kind === "property_to_link"
      ? [
          `column ${named} becomes link ${link.link}; ${lost}`,
          `  add column ${link.tableId}.${link.columns[1]}`,
          ...keyLines(link),
        ]
      : [
          `column ${named} becomes a property, link ${link.link} goes; ${lost}`,
          `  drop column ${link.tableId}.${link.columns[1]} and the keys of the link`,
          ...(link.uniqueIndex
            ? [`  drop unique index ${link.uniqueIndex}`]
            : []),
        ];
  });
}

/** Whether a removed link had this column. */
const removedColumn = (
  change: OntologyFileChange,
  tableId: string,
  column: string,
): boolean =>
  change.links.some(
    (link) =>
      link.kind === "removed" &&
      link.tableId === tableId &&
      link.columns.includes(column),
  );

/**
 * What `ontology push` stops at although nothing is lost: what it never runs,
 * and what may fail on the rows a table already has.
 */
function pushNotes(change: OntologyFileChange): {
  never: string[];
  onRows: string[];
} {
  const never: string[] = [];
  const onRows: string[] = [];
  for (const { kind, tableId, field, entity } of change.changes) {
    if (kind === "add_enum_value") {
      never.push(`a new enum value in ${tableId}.${field}`);
    }
    // Under the name of a removed link's column it is no new column.
    if (kind === "add_field" && !removedColumn(change, tableId, field!)) {
      onRows.push(`new column ${tableId}.${field}`);
    }
    if (
      kind === "add_link" &&
      change.links.find((l) => l.link === entity)!.onExistingTable
    ) {
      onRows.push(`new link ${entity}`);
    }
  }
  for (const item of change.kept) {
    if (item.kind !== "renamed_link") {
      const { link } = item;
      if (item.kind === "property_to_link") {
        onRows.push(`the keys of link ${link.link}`);
        // A one-to-one link also fails on two rows with one target.
        if (link.uniqueIndex) {
          onRows.push(`new unique index ${link.uniqueIndex}`);
        }
      } else never.push(`the removal of link ${link.link}`);
      continue;
    }
    const [old, now] = [item.from.uniqueIndex, item.to.uniqueIndex];
    if (old === now) continue;
    if (old) never.push(`the removal of unique index ${old}`);
    if (now) onRows.push(`new unique index ${now}`);
  }
  for (const { tableId, replaced } of change.identityKeys) {
    if (replaced) never.push(`the changed identity keys of ${tableId}`);
    else onRows.push(`new identity keys of ${tableId}`);
  }
  const line = (start: string, items: string[]) =>
    items.length > 0 ? [`${start} ${items.join(", ")}; see ${BY_HAND}.`] : [];
  return {
    never: line("`hexagen ontology push` does not run", never),
    onRows: line(
      "Where a table already has rows, `hexagen ontology push` can stop at",
      onRows,
    ),
  };
}

/** The readable form of a change. */
function render(change: OntologyFileChange, refused: boolean): string[] {
  const { report } = change;
  if (report.status === "unchanged") {
    return [
      "No change to the database, access rules, agent tools, actions or certified elements.",
    ];
  }
  const out: string[] = [];
  const section = (title: string, lines: readonly string[]) => {
    if (lines.length > 0) out.push(`${title}:`, ...lines.map((l) => `  ${l}`));
  };
  const tables = change.changes.flatMap((item) => {
    const lost = item.destructive ? " (destructive)" : "";
    const column = `${item.tableId}.${item.field}`;
    switch (item.kind) {
      case "add_entity":
        return [`add table ${item.tableId}`];
      case "drop_entity":
        return [`drop table ${item.tableId}${lost}`];
      case "add_field":
        return [`add column ${column}`];
      case "drop_field":
        return [`drop column ${column}${lost}`];
      case "add_enum_value":
        return [`add enum value to ${column}`];
      case "add_link":
      case "drop_link": {
        const added = item.kind === "add_link";
        const link = change.links.find((l) => l.link === item.entity)!;
        return [
          `${added ? "add" : "drop"} link ${item.entity}: table ${link.tableId}${lost}`,
          `  columns ${link.columns.join(", ")}`,
          ...keyLines(link),
        ];
      }
    }
  });
  const lines = [...tables, ...keptLines(change)];
  if (lines.length === 0) out.push("No table or column is added or dropped.");
  section("Tables and columns", lines);
  // A policy listed as removed and added may be the same one as before.
  const rules = report.rls_policies.filter(
    (p) =>
      p.kind === "modified" ||
      !change.unchangedPolicies.includes(`${p.table}.${p.policy_name}`),
  );
  section(
    "Access rules",
    rules.map((p) => `${p.kind} policy ${p.policy_name} on ${p.table}`),
  );
  section(
    "Agent tools",
    report.mcp_tools.map((t) => `${t.kind} ${t.tool_kind} tool ${t.name}`),
  );
  section(
    "Actions",
    report.kinetic_actions.map((a) => `${a.kind} action ${a.name}`),
  );
  section(
    "No longer certified",
    report.certified_elements.map(
      (e) => `${e.element_kind} ${e.name} (${e.reason})`,
    ),
  );
  // The report also counts files that `ontology generate` does not write.
  const files = report.artefacts
    .filter((a) => change.generatedFiles.includes(a.path))
    .map((a) => `${a.kind} ${a.path}`);
  section("Generated files that differ", files);
  section(
    "Consequences",
    report.consequences.map((c) => `${c.kind} ${c.subject}: ${c.detail}`),
  );
  const addsLink =
    change.changes.some((item) => item.kind === "add_link") ||
    change.kept.some((item) => item.kind === "property_to_link");
  if (addsLink) out.push(LINK_LOCKS);
  const { never, onRows } = pushNotes(change);
  out.push(...never, ...onRows);
  if (!refused && (tables.length > 0 || files.length > 0)) {
    out.push(APPLY_POLICIES);
  }
  return out;
}

/** Why a change that loses data is refused, and what `push` does with it. */
function refusal(change: OntologyFileChange, lost: string[]): string {
  const dropped: string[] = [];
  const retyped: string[] = [];
  const left: string[] = [];
  for (const item of change.changes) {
    const link = change.links.find((l) => l.link === item.entity);
    if (item.kind === "drop_entity") left.push(item.tableId);
    if (item.kind === "drop_link" && link !== undefined) {
      if (link.tableGoes) left.push(link.tableId);
      else {
        for (const column of link.columns) {
          // A property that takes the column's place has another type.
          const taken = change.changes.some(
            (c) =>
              c.kind === "add_field" &&
              c.tableId === link.tableId &&
              c.field === column,
          );
          (taken ? retyped : dropped).push(`${link.tableId}.${column}`);
        }
      }
    }
    if (item.kind === "drop_field") {
      const column = `${item.tableId}.${item.field}`;
      // A link that takes the column's place has another type.
      const taken = change.links.some(
        (l) =>
          l.kind === "added" &&
          l.tableId === item.tableId &&
          l.columns.includes(item.field!),
      );
      (taken ? retyped : dropped).push(column);
    }
  }
  // What a renamed link, or a swap of a property and a link, leaves in place.
  const kept = change.kept.map((item) => {
    if (item.kind !== "renamed_link") {
      return `${item.link.tableId}.${item.column}`;
    }
    const { tableId, columns } = item.to;
    return columns.length > 2 ? tableId : `${tableId}.${columns[0]}`;
  });
  const renamed = change.changes.some(
    (item) =>
      item.kind === "drop_field" &&
      change.changes.some(
        (c) => c.kind === "add_field" && c.tableId === item.tableId,
      ),
  );
  const does = [
    ...(dropped.length > 0
      ? [`refuses a dropped column (${dropped.join(", ")})`]
      : []),
    ...(retyped.length > 0
      ? [`refuses a change of a column's type (${retyped.join(", ")})`]
      : []),
    ...(left.length > 0
      ? [
          `leaves a removed table (${[...new Set(left)].join(", ")}) with its rows and policies`,
        ]
      : []),
  ];
  const enums = change.removedTableEnums;
  const fresh = change.changes.some((item) => item.kind === "add_entity");
  return [
    `refused: the change drops or can lose data: ${lost.join(", ")}.`,
    ...(does.length > 0
      ? [`\`hexagen ontology push\` ${does.join(" and ")}.`]
      : []),
    ...(kept.length > 0
      ? [`\`hexagen ontology push\` keeps the values of ${kept.join(", ")}.`]
      : []),
    ...(renamed
      ? ["If this is a rename, rename the column; its values stay."]
      : []),
    ...(enums.length > 0
      ? [
          `It refuses the whole plan while the enum type of a removed table is there (${enums.join(", ")}).`,
        ]
      : []),
    ...(left.length > 0 && fresh
      ? [
          "A table added by this change, also for a renamed entity, starts empty.",
        ]
      : []),
    "See the README.",
  ].join(" ");
}

/** The text of an older copy of the source: a regular file, not a link. */
async function readOldFile(
  root: string,
  file: string,
  maxBytes: number,
): Promise<string> {
  const target = path.resolve(file);
  const inside = !path.relative(root, target).startsWith("..");
  const linked = inside ? await refuseSymlinkedPath(root, target) : null;
  if (linked !== null) throw new Error(`--from-file refused: ${linked}`);
  const read = await safeReadBytes(target, maxBytes);
  if (!read.ok) {
    throw new Error(
      read.why === "too-large"
        ? `--from-file ${file} is larger than ${maxBytes} bytes`
        : `--from-file ${file} is not a readable regular file`,
    );
  }
  return read.bytes.toString("utf8");
}

/** Never throws. */
export async function runOntologyPlan(
  options: OntologyPlanOptions = {},
): Promise<OntologyPlanOutcome> {
  try {
    const { fromRef, fromFile } = options;
    if ((fromRef === undefined) === (fromFile === undefined)) {
      return stop(2, "give exactly one of --from-ref and --from-file");
    }
    if (fromRef?.startsWith("-")) {
      return stop(2, `--from-ref ${fromRef} may not start with "-"`);
    }
    const opened = await openOntologyWorkspace(options.root);
    if ("reason" in opened) return stop(2, opened.reason);
    const { workspace } = opened;

    const compiler = await import("./compiler.js");
    const maxBytes = compiler.MAX_ONTOLOGY_SOURCE_BYTES;
    const current = await safeReadBytes(workspace.sourcePath, maxBytes);
    if (!current.ok) {
      return stop(
        2,
        current.why === "too-large"
          ? `${workspace.source} is larger than ${maxBytes} bytes`
          : `${workspace.source} is not a readable regular file`,
      );
    }
    let before;
    let oldName: string;
    if (fromRef !== undefined) {
      before = await readOntologyAtRef(workspace.root, fromRef, maxBytes);
      oldName = `${before.source} at ${fromRef}`;
    } else {
      before = {
        text: await readOldFile(workspace.root, fromFile!, maxBytes),
        knownBoundedContexts: workspace.knownBoundedContexts,
      };
      oldName = `--from-file ${fromFile}`;
    }

    const planned = compiler.planOntologyFileChange({
      before,
      after: {
        text: current.bytes.toString("utf8"),
        knownBoundedContexts: workspace.knownBoundedContexts,
      },
      parse: parseOntologyYaml,
      now: options.now,
    });
    if (!planned.success) {
      const { stage, error } = planned.error;
      const said = `[${error.code}] ${error.message}`;
      if (stage !== "plan") {
        const name = stage === "before" ? oldName : workspace.source;
        return stop(2, `Ontology not planned: ${name}: ${said}`);
      }
      return error.code === "BOUNDS_EXCEEDED" || error.code === "HOSTILE_INPUT"
        ? stop(2, `Ontology not planned: it could not be finished: ${said}`)
        : stop(1, `refused: ${said}`);
    }

    const change = planned.value;
    const lost = change.report.consequences
      .filter((item) => item.kind === "new_destructive_migration")
      .map((item) => item.subject);
    const json = options.json === true;
    // The text output says it on stdout; JSON has no field for it.
    const told = json ? pushNotes(change).never : [];
    return {
      exitCode: lost.length > 0 ? 1 : 0,
      out: json
        ? [compact(change.json)]
        : render(change, lost.length > 0).map(printable),
      err: [...(lost.length > 0 ? [refusal(change, lost)] : []), ...told].map(
        printable,
      ),
    };
  } catch (error) {
    return stop(
      2,
      `Ontology not planned: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
