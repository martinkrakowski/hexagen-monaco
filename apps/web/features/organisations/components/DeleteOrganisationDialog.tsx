"use client";

import { useState } from "react";
import Link from "next/link";
import { FormField, Input } from "@hexagen/ui";
import type { OrgsGatewayError } from "@/lib/adapters/http-orgs.adapter";
import { ConfirmDialog } from "./ConfirmDialog";

/** `projectCount` is set when the organisation still owns projects. */
export type DeleteRefusal = Pick<OrgsGatewayError, "message" | "projectCount">;

interface DeleteOrganisationDialogProps {
  readonly name: string;
  readonly busy: boolean;
  readonly refusal: DeleteRefusal | null;
  readonly onDelete: () => void;
  readonly onShowProjects: () => void;
  readonly onClose: () => void;
}

export function DeleteOrganisationDialog({
  name,
  busy,
  refusal,
  onDelete,
  onShowProjects,
  onClose,
}: DeleteOrganisationDialogProps) {
  const [typed, setTyped] = useState("");
  const matches = typed === name;
  const count = refusal?.projectCount;

  return (
    <ConfirmDialog
      title="Delete organisation"
      description="This cannot be undone. Projects are never deleted with it. It permanently deletes every member's editor workspaces, governance threads, brownfield drafts and canvas layouts saved on the server for this organisation, its run history, teams and pending invitations, removes all members and revokes its project shares."
      confirmLabel="Delete organisation"
      busy={busy}
      confirmDisabled={!matches}
      onConfirm={onDelete}
      onClose={onClose}
    >
      <FormField label={`Type "${name}" to confirm`} htmlFor="delete-org-name">
        <Input
          id="delete-org-name"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && matches && !busy) onDelete();
          }}
          disabled={busy}
          autoComplete="off"
        />
      </FormField>
      {refusal && (
        <div role="alert" className="mt-4 text-sm text-destructive">
          {count === undefined ? (
            <p>{refusal.message}</p>
          ) : (
            <>
              <p>
                {`This organisation still owns ${count} ${count === 1 ? "project" : "projects"}. Nothing was deleted.`}
              </p>
              <Link
                href="/projects"
                onClick={onShowProjects}
                className="underline"
              >
                View its projects
              </Link>
            </>
          )}
        </div>
      )}
    </ConfirmDialog>
  );
}
