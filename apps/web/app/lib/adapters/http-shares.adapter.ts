import type { Result } from "@hexagen/shared";
import type {
  GranteeType,
  ShareRole,
} from "../../../lib/platform/project-shares-store";
import { fetchWithCsrf } from "../csrf-fetch";

/** Client gateway for the shares of one project. It never throws. */

export interface ShareEntry {
  readonly granteeType: GranteeType;
  readonly granteeId: string;
  readonly role: ShareRole;
  /** `@login`, `@org` or `@org/team`; null when it can no longer be named. */
  readonly handle: string | null;
}

export interface SharesGatewayError {
  /** The server's `message` when the body carried one. */
  readonly message: string;
}

export interface ProjectRef {
  readonly ownerId: string;
  readonly projectId: string;
}

function sharesUrl({ ownerId, projectId }: ProjectRef): string {
  return `/api/tenants/${encodeURIComponent(ownerId)}/projects/${encodeURIComponent(projectId)}/shares`;
}

async function refusalMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body?.message === "string") return body.message;
  } catch {
    // A refusal without a JSON body still gets the status.
  }
  return `Sharing request failed (${response.status})`;
}

export class HttpSharesAdapter {
  constructor(private readonly fetchImpl: typeof fetch = fetchWithCsrf) {}

  private async request(
    url: string,
    init?: RequestInit,
  ): Promise<Result<unknown, SharesGatewayError>> {
    try {
      const response = await this.fetchImpl(url, {
        ...init,
        headers: { "Content-Type": "application/json" },
      });
      if (!response.ok) {
        return {
          success: false,
          error: { message: await refusalMessage(response) },
        };
      }
      return { success: true, value: await response.json() };
    } catch {
      return {
        success: false,
        error: { message: "Sharing request failed" },
      };
    }
  }

  async list(
    project: ProjectRef,
  ): Promise<Result<ShareEntry[], SharesGatewayError>> {
    const result = await this.request(sharesUrl(project));
    if (!result.success) return result;
    const shares = (result.value as { shares?: unknown } | null)?.shares;
    if (!Array.isArray(shares)) {
      return {
        success: false,
        error: { message: "Sharing response was not understood" },
      };
    }
    return { success: true, value: shares as ShareEntry[] };
  }

  async create(
    project: ProjectRef,
    input: { grantee: string; role: ShareRole },
  ): Promise<Result<void, SharesGatewayError>> {
    const result = await this.request(sharesUrl(project), {
      method: "POST",
      body: JSON.stringify(input),
    });
    if (!result.success) return result;
    return { success: true, value: undefined };
  }

  async revoke(
    project: ProjectRef,
    grantee: { granteeType: GranteeType; granteeId: string },
  ): Promise<Result<void, SharesGatewayError>> {
    const result = await this.request(
      `${sharesUrl(project)}/${encodeURIComponent(grantee.granteeType)}/${encodeURIComponent(grantee.granteeId)}`,
      { method: "DELETE" },
    );
    if (!result.success) return result;
    return { success: true, value: undefined };
  }
}
