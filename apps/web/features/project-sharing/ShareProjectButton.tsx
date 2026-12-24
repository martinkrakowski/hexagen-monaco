"use client";

import { useState } from "react";
import { Users } from "lucide-react";
import { Button } from "@hexagen/ui";
import { useSavedProjects } from "@/hooks/useSavedProjects";
import { ShareDialog } from "./ShareDialog";

/** The header's share action; renders nothing where sharing is not offered. */
export function ShareProjectButton({
  projectId,
}: {
  readonly projectId: string;
}) {
  const { projects, projectSharing } = useSavedProjects();
  const [open, setOpen] = useState(false);
  const project = projects.find((p) => p.id === projectId);
  const sharing = project ? projectSharing(project.id) : null;
  if (!project || !sharing) return null;

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Users aria-hidden="true" className="h-3.5 w-3.5 mr-1" />
        Share
      </Button>
      {open && (
        <ShareDialog
          projectId={project.id}
          projectName={project.name}
          sharing={sharing}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
