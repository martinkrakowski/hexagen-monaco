import initial from "./0001_initial.sql?raw";
import revsAndDetail from "./0002_owner_document_revs_and_audit_detail.sql?raw";
import byok from "./0003_byok.sql?raw";
import decisionReceipts from "./0004_decision_receipts.sql?raw";
import projectCreator from "./0005_project_creator.sql?raw";
import architectureChanges from "./0006_architecture_changes.sql?raw";
import byokKeys from "./0007_byok_keys.sql?raw";

export interface PgMigration {
  version: number;
  name: string;
  sql: string;
  /** Default true. With false the SQL and the bookkeeping row run outside a
   * transaction; the migration must then be idempotent AND must be exactly ONE
   * statement (Postgres runs a multi-statement query as one implicit
   * transaction, so a second statement would put it back inside one). A
   * transactional migration must not contain BEGIN or COMMIT. */
  transactional?: boolean;
}

export const PG_MIGRATIONS: readonly PgMigration[] = [
  { version: 1, name: "initial", sql: initial },
  {
    version: 2,
    name: "owner_document_revs_and_audit_detail",
    sql: revsAndDetail,
  },
  { version: 3, name: "byok", sql: byok },
  {
    version: 4,
    name: "decision_receipts",
    sql: decisionReceipts,
  },
  { version: 5, name: "project_creator", sql: projectCreator },
  { version: 6, name: "architecture_changes", sql: architectureChanges },
  { version: 7, name: "byok_keys", sql: byokKeys },
];
