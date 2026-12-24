"use client";

import { Alert } from "@hexagen/ui";
import { useSavedProjects } from "../../app/hooks/useSavedProjects";

/**
 * Says where code edits stay while a project shared for editing is open.
 * Silent while the editor is closed or is not saving: it would not be true.
 */
export function SharedCodeNotice({
  projectId,
  unconfirmed = false,
  notSaving = false,
}: {
  projectId: string | null;
  unconfirmed?: boolean;
  notSaving?: boolean;
}) {
  const { sharedAccess } = useSavedProjects();
  if (unconfirmed || notSaving) return null;
  if (projectId === null || sharedAccess(projectId) !== "write") return null;
  return (
    <Alert tone="warning" title="Code edits stay in this browser">
      <p>
        Edits to code files here are not saved to the project owner&apos;s copy.
        Copy anything the others need.
      </p>
    </Alert>
  );
}
