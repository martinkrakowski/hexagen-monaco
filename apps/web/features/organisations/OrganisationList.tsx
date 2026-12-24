"use client";

import { useCallback, useEffect, useState, type ComponentType } from "react";
import Link from "next/link";
import { Badge, Button } from "@hexagen/ui";
import { ProjectsShell } from "@/ProjectsShell";
import { useTenant } from "@/contexts/TenantContext";
import { HttpOrgsAdapter } from "@/lib/adapters/http-orgs.adapter";
import type { OrgMembershipSummary } from "../../lib/platform";
import { ORG_ROLE_LABELS } from "./domain/role-labels";

const gateway = new HttpOrgsAdapter();

export interface CreateDialogProps {
  readonly onCreated: (orgId: string) => Promise<void>;
  readonly onClose: () => void;
}

export function OrganisationList({
  createDialog: CreateDialog,
}: {
  /** Supplied by the route, which may compose across features. */
  readonly createDialog: ComponentType<CreateDialogProps>;
}) {
  const { selectTenant, refresh } = useTenant();
  const [orgs, setOrgs] = useState<OrgMembershipSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    const result = await gateway.listOrgs();
    if (!result.success) {
      setError(result.error.message);
      return;
    }
    setError(null);
    setOrgs(result.value);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreated = async (orgId: string) => {
    await refresh();
    selectTenant(orgId);
    await load();
    setCreating(false);
  };

  return (
    <ProjectsShell title="Organisations">
      <div className="p-4 space-y-4 max-w-3xl mx-auto">
        <div className="flex items-center justify-between gap-2">
          <h1 className="text-2xl font-bold">Organisations</h1>
          <Button onClick={() => setCreating(true)}>Create organisation</Button>
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {orgs === null && !error && (
          <p role="status" className="text-sm text-muted-foreground">
            Loading…
          </p>
        )}
        {orgs?.length === 0 && (
          <p className="text-sm text-muted-foreground">
            You do not belong to an organisation yet.
          </p>
        )}
        <ul className="divide-y divide-border">
          {orgs?.map((org) => (
            <li key={org.id} className="flex items-center gap-2 py-2">
              <Link
                href={`/account/organisations/${encodeURIComponent(org.id)}`}
                className="flex-1 truncate font-medium underline"
              >
                {org.name}
              </Link>
              <Badge variant="outline">{ORG_ROLE_LABELS[org.role]}</Badge>
            </li>
          ))}
        </ul>
      </div>
      {creating && (
        <CreateDialog
          onCreated={handleCreated}
          onClose={() => setCreating(false)}
        />
      )}
    </ProjectsShell>
  );
}
