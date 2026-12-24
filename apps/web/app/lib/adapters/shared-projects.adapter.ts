import type {
  PersistenceError,
  Result,
  SavedProject,
  SavedProjectsPersistencePort,
} from "@hexagen/shared";
import type { SharedProjectGrant } from "../../../lib/platform";
import { getActiveTenantId } from "../active-tenant";
import {
  isProjectPermissionPort,
  isProjectSharingPort,
  isUnauthenticatedPersistenceError,
  type ProjectPermissionPort,
  type ProjectSharing,
  type ProjectSharingPort,
} from "./http-saved-projects.adapter";

export type SharedAccess = "read" | "write";

/** Which projects of the list are shared with the user, and how. */
export interface SharedProjectsPort {
  sharedAccess(id: string): SharedAccess | null;
}

export function isSharedProjectsPort(
  port: SavedProjectsPersistencePort,
): port is SavedProjectsPersistencePort & SharedProjectsPort {
  return (
    "sharedAccess" in port &&
    typeof (port as SharedProjectsPort).sharedAccess === "function"
  );
}

export const VIEW_ONLY_MESSAGE = "You can view this project but not change it";
export const NO_LONGER_ALLOWED_MESSAGE =
  "You can no longer change this project";
export const SHARED_DELETE_MESSAGE =
  "A project shared with you cannot be deleted";

interface SharedGrants {
  listShared(): Promise<Result<SharedProjectGrant[], unknown>>;
}

/** The records of one owner, addressed by that owner. */
interface OwnerRecords {
  loadProjectRecord(
    id: string,
  ): Promise<Result<SavedProject, PersistenceError>>;
  updateProjectRecord(
    id: string,
    updater: (project: SavedProject) => SavedProject,
  ): Promise<Result<SavedProject, PersistenceError>>;
}

interface SharedEntry {
  readonly access: SharedAccess;
  readonly records: OwnerRecords;
}

function refused(message: string): { success: false; error: PersistenceError } {
  return {
    success: false,
    error: { kind: "Unknown", message, cause: undefined },
  };
}

function explain<T>(
  result: Result<T, PersistenceError>,
): Result<T, PersistenceError> {
  return !result.success && isUnauthenticatedPersistenceError(result.error)
    ? refused(NO_LONGER_ALLOWED_MESSAGE)
    : result;
}

/**
 * Adds the projects shared with the user to their own list, and sends every
 * read and write of those to the owner's address. They are never handed to
 * the wrapped port, so the browser copy holds only the user's own projects.
 */
export class SharedProjectsAdapter
  implements
    SavedProjectsPersistencePort,
    ProjectPermissionPort,
    ProjectSharingPort,
    SharedProjectsPort
{
  /**
   * An entry stays after its share ends, so a later write still goes to the
   * owner's address and is answered there.
   */
  private readonly shared = new Map<string, SharedEntry>();
  private readonly owners = new Map<string, OwnerRecords>();

  constructor(
    private readonly own: SavedProjectsPersistencePort,
    private readonly grants: SharedGrants,
    private readonly recordsOf: (ownerId: string) => OwnerRecords,
    private readonly tenantIdSource: () => string | null = getActiveTenantId,
  ) {}

  sharedAccess(id: string): SharedAccess | null {
    return this.shared.get(id)?.access ?? null;
  }

  canDeleteProject(id: string): boolean {
    if (this.shared.has(id)) return false;
    return isProjectPermissionPort(this.own)
      ? this.own.canDeleteProject(id)
      : true;
  }

  projectSharing(id: string): ProjectSharing | null {
    if (this.shared.has(id)) return null;
    return isProjectSharingPort(this.own) ? this.own.projectSharing(id) : null;
  }

  /** Shared projects are listed beside the user's own, not an organisation's. */
  async loadProjects(): Promise<Result<SavedProject[], PersistenceError>> {
    const personal = this.tenantIdSource() === null;
    const own = await this.own.loadProjects();
    if (!own.success) return own;
    const ownIds = new Set(own.value.map((project) => project.id));
    for (const id of ownIds) this.shared.delete(id);
    if (!personal) return own;
    const shared = await this.loadShared(ownIds);
    return { success: true, value: [...own.value, ...shared] };
  }

  private recordsFor(ownerId: string): OwnerRecords {
    const known = this.owners.get(ownerId);
    if (known) return known;
    const records = this.recordsOf(ownerId);
    this.owners.set(ownerId, records);
    return records;
  }

  private async loadShared(
    ownIds: ReadonlySet<string>,
  ): Promise<SavedProject[]> {
    const granted = await this.grants.listShared();
    if (!granted.success) return [];
    const loaded = await Promise.all(
      granted.value
        .filter((grant) => !ownIds.has(grant.projectId))
        .map(async (grant) => {
          const records = this.recordsFor(grant.ownerId);
          const project = await records.loadProjectRecord(grant.projectId);
          if (!project.success) return null;
          this.shared.set(grant.projectId, { access: grant.role, records });
          return project.value;
        }),
    );
    return loaded.filter((project) => project !== null);
  }

  saveProjects(
    projects: SavedProject[],
  ): Promise<Result<void, PersistenceError>> {
    return this.own.saveProjects(
      projects.filter((project) => !this.shared.has(project.id)),
    );
  }

  createProjectRecord(
    project: SavedProject,
  ): Promise<Result<SavedProject, PersistenceError>> {
    return this.own.createProjectRecord(project);
  }

  async updateProjectRecord(
    id: string,
    updater: (project: SavedProject) => SavedProject,
  ): Promise<Result<SavedProject, PersistenceError>> {
    const entry = this.shared.get(id);
    if (!entry) return this.own.updateProjectRecord(id, updater);
    if (entry.access === "write") {
      return explain(await entry.records.updateProjectRecord(id, updater));
    }
    // An updater that changes nothing is a read, which a viewer may do.
    const current = explain(await entry.records.loadProjectRecord(id));
    if (!current.success) return current;
    return updater(current.value) === current.value
      ? current
      : refused(VIEW_ONLY_MESSAGE);
  }

  async deleteProjectRecord(
    id: string,
  ): Promise<Result<void, PersistenceError>> {
    if (this.shared.has(id)) return refused(SHARED_DELETE_MESSAGE);
    return this.own.deleteProjectRecord(id);
  }
}
