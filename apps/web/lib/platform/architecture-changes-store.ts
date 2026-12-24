import type { ArchitectureCommand } from "@hexagen/project-configuration";
import { appendAudit, type AuditAction } from "./audit-log-store";
import type { PlatformDb, PlatformDbSession } from "./db";
import { UPDATE_PROJECT_SQL } from "./saved-projects-store";

/** A proposal not decided in this time expires; undo is open this long too. */
export const CHANGE_LIFETIME_MS = 24 * 60 * 60 * 1000;

export type ChangeStatus =
  | "proposed"
  | "accepted"
  | "undone"
  | "rejected"
  | "expired";

export interface ArchitectureChange {
  id: string;
  ownerId: string;
  projectId: string;
  createdBy: string;
  baseRev: number;
  resultRev: number | null;
  request: string;
  commands: ArchitectureCommand[];
  status: ChangeStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  /** The project before the accept, as stored text. */
  beforePayload: string | null;
}

export interface ChangeKey {
  ownerId: string;
  projectId: string;
  changeId: string;
}

export interface NewChange {
  ownerId: string;
  projectId: string;
  createdBy: string;
  baseRev: number;
  request: string;
  commands: ArchitectureCommand[];
}

/** The project an accept writes, built from the project at `baseRev`. */
export interface NextProject {
  name: string;
  payload: string;
  updatedAt: number;
}

export type DecisionOutcome =
  | { kind: "done"; rev: number }
  /** No such change. */
  | { kind: "missing" }
  /** The change is in another state, or too old. */
  | { kind: "not_open" }
  /** The project is not at the version the change was made for. */
  | { kind: "changed" };

export interface ArchitectureChangesStore {
  /** Store a proposal; the same user's open one for the project ends. */
  create(change: NewChange): Promise<ArchitectureChange>;
  find(key: ChangeKey): Promise<ArchitectureChange | null>;
  accept(
    key: ChangeKey,
    actorId: string,
    next: NextProject,
  ): Promise<DecisionOutcome>;
  reject(key: ChangeKey): Promise<DecisionOutcome>;
  undo(key: ChangeKey, actorId: string): Promise<DecisionOutcome>;
  /**
   * The changes this user asked for, for their account export. Writes
   * nothing: expiry is applied to what is returned only.
   */
  listForUser(userId: string): Promise<Record<string, unknown>[]>;
}

interface ChangeRow {
  id: string;
  owner_id: string;
  project_id: string;
  created_by: string;
  base_rev: number;
  result_rev: number | null;
  request: string;
  commands: string;
  before_payload: string | null;
  status: ChangeStatus;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
}

const COLUMNS =
  "id, owner_id, project_id, created_by, base_rev, result_rev, request, commands, before_payload, status, hx_ms(created_at) AS created_at, hx_ms(expires_at) AS expires_at, hx_ms(decided_at) AS decided_at";
const SELECT_ONE = `SELECT ${COLUMNS} FROM architecture_changes WHERE id = ? AND owner_id = ? AND project_id = ?`;
const SELECT_PROJECT =
  "SELECT payload, rev FROM saved_projects WHERE owner_id = ? AND id = ?";

function toChange(row: ChangeRow): ArchitectureChange {
  const time = (value: number | null) =>
    value === null ? null : Number(value);
  return {
    id: row.id,
    ownerId: row.owner_id,
    projectId: row.project_id,
    createdBy: row.created_by,
    baseRev: row.base_rev,
    resultRev: row.result_rev,
    request: row.request,
    commands: JSON.parse(row.commands) as ArchitectureCommand[],
    status: row.status,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    decidedAt: time(row.decided_at),
    beforePayload: row.before_payload,
  };
}

async function readChange(
  session: PlatformDbSession,
  { changeId, ownerId, projectId }: ChangeKey,
): Promise<ArchitectureChange | null> {
  const row = await session.get<ChangeRow>(SELECT_ONE, [
    changeId,
    ownerId,
    projectId,
  ]);
  return row ? toChange(row) : null;
}

export function createArchitectureChangesStore(
  db: PlatformDb,
): ArchitectureChangesStore {
  /**
   * There is no timer: each use of the table first ends old proposals and
   * empties earlier projects that are past their day.
   */
  async function sweep(): Promise<void> {
    const now = Date.now();
    await db.run(
      "UPDATE architecture_changes SET status = 'expired' WHERE status = 'proposed' AND expires_at <= hx_ts(@now)",
      { now },
    );
    await db.run(
      "UPDATE architecture_changes SET before_payload = NULL WHERE before_payload IS NOT NULL AND decided_at <= hx_ts(@cutoff)",
      { cutoff: now - CHANGE_LIFETIME_MS },
    );
  }

  /**
   * Write `payload` over the project, only while it is still at `rev`, and
   * record who did it. Returns the new rev, or null when the project moved.
   */
  async function writeProject(
    tx: PlatformDbSession,
    change: ArchitectureChange,
    next: NextProject,
    rev: number,
    actorId: string,
    action: AuditAction,
  ): Promise<number | null> {
    const written = await tx.get<{ rev: number }>(UPDATE_PROJECT_SQL, {
      id: change.projectId,
      owner_id: change.ownerId,
      name: next.name,
      payload: next.payload,
      updated_at: next.updatedAt,
      updated_by: actorId,
      expected_rev: rev,
      expected_updated_at: null,
    });
    if (!written) return null;
    await appendAudit(tx, {
      actorId,
      action,
      subjectOwnerId: change.ownerId,
      subjectId: change.projectId,
    });
    return written.rev;
  }

  return {
    async create(change) {
      await sweep();
      const id = crypto.randomUUID();
      const createdAt = Date.now();
      const expiresAt = createdAt + CHANGE_LIFETIME_MS;
      await db.transaction(async (tx) => {
        await tx.run(
          "UPDATE architecture_changes SET status = 'expired' WHERE owner_id = ? AND project_id = ? AND created_by = ? AND status = 'proposed'",
          [change.ownerId, change.projectId, change.createdBy],
        );
        await tx.run(
          `INSERT INTO architecture_changes (id, owner_id, project_id, created_by, base_rev, request, commands, status, created_at, expires_at)
           VALUES (@id, @owner_id, @project_id, @created_by, @base_rev, @request, @commands, 'proposed', hx_ts(@created_at), hx_ts(@expires_at))`,
          {
            id,
            owner_id: change.ownerId,
            project_id: change.projectId,
            created_by: change.createdBy,
            base_rev: change.baseRev,
            request: change.request,
            commands: JSON.stringify(change.commands),
            created_at: createdAt,
            expires_at: expiresAt,
          },
        );
      });
      return {
        ...change,
        id,
        resultRev: null,
        status: "proposed",
        createdAt,
        expiresAt,
        decidedAt: null,
        beforePayload: null,
      };
    },

    async find(key) {
      await sweep();
      return readChange(db, key);
    },

    async accept(key, actorId, next) {
      await sweep();
      return db.transaction(async (tx): Promise<DecisionOutcome> => {
        const change = await readChange(tx, key);
        if (!change) return { kind: "missing" };
        if (change.status !== "proposed" || change.expiresAt <= Date.now()) {
          return { kind: "not_open" };
        }
        const before = await tx.get<{ payload: string; rev: number }>(
          SELECT_PROJECT,
          [change.ownerId, change.projectId],
        );
        if (!before || before.rev !== change.baseRev) {
          return { kind: "changed" };
        }
        const rev = await writeProject(
          tx,
          change,
          next,
          change.baseRev,
          actorId,
          "project.architecture.accept",
        );
        if (rev === null) return { kind: "changed" };
        await tx.run(
          "UPDATE architecture_changes SET status = 'accepted', result_rev = @rev, before_payload = @before, decided_at = hx_ts(@now) WHERE id = @id",
          { id: change.id, rev, before: before.payload, now: Date.now() },
        );
        return { kind: "done", rev };
      });
    },

    async reject(key) {
      await sweep();
      return db.transaction(async (tx): Promise<DecisionOutcome> => {
        const change = await readChange(tx, key);
        if (!change) return { kind: "missing" };
        if (change.status !== "proposed") return { kind: "not_open" };
        await tx.run(
          "UPDATE architecture_changes SET status = 'rejected', decided_at = hx_ts(@now) WHERE id = @id",
          { id: change.id, now: Date.now() },
        );
        return { kind: "done", rev: change.baseRev };
      });
    },

    async undo(key, actorId) {
      await sweep();
      return db.transaction(async (tx): Promise<DecisionOutcome> => {
        const change = await readChange(tx, key);
        if (!change) return { kind: "missing" };
        const { status, beforePayload, resultRev } = change;
        if (
          status !== "accepted" ||
          beforePayload === null ||
          resultRev === null
        ) {
          return { kind: "not_open" };
        }
        // The earlier project, with a new time so that it reads as the latest.
        const updatedAt = Date.now();
        const earlier = JSON.parse(beforePayload) as { name: string };
        const rev = await writeProject(
          tx,
          change,
          {
            name: earlier.name,
            payload: JSON.stringify({ ...earlier, updatedAt }),
            updatedAt,
          },
          resultRev,
          actorId,
          "project.architecture.undo",
        );
        if (rev === null) return { kind: "changed" };
        await tx.run(
          "UPDATE architecture_changes SET status = 'undone', before_payload = NULL WHERE id = @id",
          { id: change.id },
        );
        return { kind: "done", rev };
      });
    },

    async listForUser(userId) {
      const now = Date.now();
      const rows = await db.all<ChangeRow>(
        `SELECT ${COLUMNS} FROM architecture_changes WHERE created_by = ? ORDER BY created_at, id`,
        [userId],
      );
      return rows.map((row) => {
        const { commands, beforePayload, ...change } = toChange(row);
        if (change.status === "proposed" && change.expiresAt <= now) {
          change.status = "expired";
        }
        // Project content is exported for the user's own projects only.
        if (change.ownerId !== userId) return change;
        return {
          ...change,
          commands,
          beforeProject:
            beforePayload &&
            change.decidedAt !== null &&
            change.decidedAt > now - CHANGE_LIFETIME_MS
              ? JSON.parse(beforePayload)
              : null,
        };
      });
    },
  };
}
