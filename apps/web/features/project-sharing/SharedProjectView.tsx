"use client";

import { useEffect } from "react";
import { Button } from "@hexagen/ui";
import { useActiveWorkspace } from "@/contexts/ActiveWorkspaceContext";
import type { SavedProject } from "@/hooks/useSavedProjects";

interface SharedProjectViewProps {
  project: SavedProject;
  onBack: () => void;
}

/** A project shared for viewing: what it holds, and nothing that changes it. */
export function SharedProjectView({ project, onBack }: SharedProjectViewProps) {
  // Controls elsewhere act on the active workspace; this project is not one.
  const { clearActiveWorkspace } = useActiveWorkspace();
  useEffect(() => {
    clearActiveWorkspace();
  }, [clearActiveWorkspace]);

  return (
    <main className="flex h-full min-h-0 flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="truncate text-lg font-medium">{project.name}</h1>
        <Button variant="outline" size="sm" onClick={onBack}>
          Back to projects
        </Button>
      </div>
      <p role="status" className="text-sm text-muted-foreground">
        You can view this project. It cannot be changed from here.
      </p>
      {project.manifestYaml ? (
        <pre className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-muted p-3 text-xs">
          {project.manifestYaml}
        </pre>
      ) : (
        <p className="text-sm text-muted-foreground">No manifest yet.</p>
      )}
    </main>
  );
}
