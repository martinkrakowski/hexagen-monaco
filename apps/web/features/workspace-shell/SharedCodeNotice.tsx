"use client";

import { Alert } from "@hexagen/ui";
import { useSavedProjects } from "../../app/hooks/useSavedProjects";

/** Says where code edits stay while a project shared for editing is open. */
export function SharedCodeNotice({ projectId }: { projectId: string | null }) {
  const { sharedAccess } = useSavedProjects();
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
