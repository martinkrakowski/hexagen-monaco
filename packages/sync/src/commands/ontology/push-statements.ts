// What `ontology push` runs of a plan: whole statements of known kinds on the
// schema's own tables, one action each. Anything else is refused, so a kind
// nobody thought of is refused too. Dropping a column, constraint, index, type,
// sequence or table is never allowed, nor TRUNCATE, nor a key action other than
// `no action`. DROP POLICY is allowed for the schema's own policies only: the
// runner creates them again in the same transaction.
//
// The patterns read a quoted value as PostgreSQL does with
// `standard_conforming_strings` on; the session that runs a statement has to
// set it.

export interface PushPlan {
  readonly statementsToExecute: readonly string[];
  readonly hasDataLoss: boolean;
}

export interface KnownObjects {
  /** Every table of the schema, with the names of its policies. */
  readonly policies: ReadonlyMap<string, readonly string[]>;
  readonly enums: readonly string[];
}

export interface CheckedPlan {
  /** The statements in the order they run; empty when anything is refused. */
  readonly ordered: string[];
  readonly refused: string[];
}

const NAME = "[A-Za-z0-9_]+";
const LITERAL = "'(?:[^']|'')*'";
const REFERENCE = `tenant_id::text \\|\\| ':' \\|\\| ${NAME}::text`;

/** The place of an allowed statement in the run, or `null` when refused. */
function rank(statement: string, known: KnownObjects): number | null {
  const match = (pattern: string) =>
    new RegExp(`^(?:${pattern})$`).exec(statement);
  const table = (name: string | undefined) =>
    name !== undefined && known.policies.has(name);
  const own = (policy: string | undefined, on: string | undefined) =>
    known.policies.get(on ?? "")?.includes(policy ?? "") === true;
  const type = `(?:uuid|text|boolean|double precision|${known.enums.map((e) => `"${e}"`).join("|") || "uuid"})`;
  const generated = `text GENERATED ALWAYS AS \\(${REFERENCE}\\) STORED`;
  const column = `"${NAME}" (?:${generated}|${type}(?: PRIMARY KEY)?(?: DEFAULT gen_random_uuid\\(\\))?(?: NOT NULL)?)`;
  const unique = `"${NAME}" UNIQUE\\("tenant_ref"\\)`;
  const line = `\\t(?:${column}|CONSTRAINT ${unique})`;

  const created = match(
    `CREATE TYPE "public"\\."(${NAME})" AS ENUM\\(${LITERAL}(?:, ${LITERAL})*\\);`,
  );
  if (created) return known.enums.includes(created[1]!) ? 0 : null;
  const tabled = match(
    `CREATE TABLE "(${NAME})" \\(\\n${line}(?:,\\n${line})*\\n\\);`,
  );
  if (tabled) return table(tabled[1]) ? 1 : null;
  // A generated column reads others, which the plan may add after it.
  const columned = match(
    `ALTER TABLE "(${NAME})" ADD COLUMN "${NAME}" ${type}(?: NOT NULL)?;`,
  );
  if (columned) return table(columned[1]) ? 2 : null;
  const stored = match(
    `ALTER TABLE "(${NAME})" ADD COLUMN "${NAME}" ${generated};`,
  );
  if (stored) return table(stored[1]) ? 3 : null;
  // Changes no row, and fails where one has no value.
  const required = match(
    `ALTER TABLE "(${NAME})" ALTER COLUMN "${NAME}" SET NOT NULL;`,
  );
  if (required) return table(required[1]) ? 2 : null;
  const indexed = match(
    `CREATE UNIQUE INDEX "${NAME}" ON "(${NAME})" USING btree \\("${NAME}"(?:,"${NAME}")*\\);|ALTER TABLE "(${NAME})" ADD CONSTRAINT ${unique};`,
  );
  if (indexed) return table(indexed[1] ?? indexed[2]) ? 4 : null;
  const keyed = match(
    `ALTER TABLE "(${NAME})" ADD CONSTRAINT "${NAME}" FOREIGN KEY \\("${NAME}"\\) REFERENCES "public"\\."(${NAME})"\\("(?:id|tenant_ref)"\\) ON DELETE no action ON UPDATE no action;`,
  );
  if (keyed) return table(keyed[1]) && table(keyed[2]) ? 5 : null;
  const secured = match(`ALTER TABLE "(${NAME})" ENABLE ROW LEVEL SECURITY;`);
  if (secured) return table(secured[1]) ? 6 : null;
  const dropped = match(`DROP POLICY "(${NAME})" ON "(${NAME})" CASCADE;`);
  if (dropped) return own(dropped[1], dropped[2]) ? 7 : null;
  // Matches the planned text.
  const policed = match(
    `CREATE POLICY "(${NAME})" ON "(${NAME})" AS (?:RESTRICTIVE FOR ALL|PERMISSIVE FOR SELECT) TO public;`,
  );
  if (policed) return own(policed[1], policed[2]) ? 8 : null;
  return null;
}

export function checkPlan(plan: PushPlan, known: KnownObjects): CheckedPlan {
  const ranked = plan.statementsToExecute.map((statement) => ({
    statement,
    at: rank(statement.trim(), known),
  }));
  const refused = ranked
    .filter((entry) => entry.at === null)
    .map((entry) => entry.statement);
  if (plan.hasDataLoss && refused.length === 0) {
    refused.push("the plan reports data loss");
  }
  if (refused.length > 0) return { ordered: [], refused };
  return {
    ordered: ranked
      .sort((a, b) => a.at! - b.at!)
      .map((entry) => entry.statement),
    refused,
  };
}
