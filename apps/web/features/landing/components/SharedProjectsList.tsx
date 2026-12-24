"use client";

import type { SavedProject } from "@/hooks/useSavedProjects";

interface SharedProjectsListProps {
  entries: readonly {
    project: SavedProject;
    access: "read" | "write";
  }[];
  onOpen: (id: string) => void;
}

/** Projects other people shared: they can be opened, nothing more from here. */
export function SharedProjectsList({
  entries,
  onOpen,
}: SharedProjectsListProps) {
  if (entries.length === 0) return null;

  return (
    <section aria-labelledby="shared-with-me" className="mt-6 space-y-2">
      <h2 id="shared-with-me" className="text-sm font-medium">
        Shared with me
      </h2>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {entries.map(({ project, access }) => (
          <li
            key={project.id}
            className="flex items-center justify-between gap-3 px-3 py-2"
          >
            <button
              type="button"
              onClick={() => onOpen(project.id)}
              className="truncate text-left text-sm text-primary hover:underline cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            >
              {project.name}
            </button>
            <span className="shrink-0 text-xs text-muted-foreground">
              {access === "write" ? "Can edit" : "Can view"}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
