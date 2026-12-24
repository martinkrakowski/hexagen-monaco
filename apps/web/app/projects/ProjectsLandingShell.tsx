"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { projectMode } from "@hexagen/shared";

import { useSavedProjects } from "@/hooks/useSavedProjects";
import { useActiveWorkspace } from "@/contexts/ActiveWorkspaceContext";
import { ProjectCardGrid } from "@/landing/ProjectCardGrid";
import { SharedProjectsList } from "@/landing/components/SharedProjectsList";
import { BrowserProjectsDialog } from "@/landing/components/BrowserProjectsDialog";
import { ProjectsShell } from "@/ProjectsShell";
import { ShareDialog } from "../../features/project-sharing/ShareDialog";
import Link from "next/link";
import { Button } from "@hexagen/ui";
import { Plus } from "lucide-react";

function LoadingSkeleton() {
  return (
    <div className="space-y-3 p-4">
      {Array.from({ length: 3 }).map((_, i) => (
        <div key={i} className="flex items-center gap-4 px-4 py-3">
          <div className="h-5 w-5 rounded bg-muted animate-shimmer" />
          <div className="h-4 w-48 rounded bg-muted animate-shimmer" />
          <div className="h-4 w-24 rounded bg-muted animate-shimmer hidden lg:block" />
          <div className="h-4 w-12 rounded bg-muted animate-shimmer hidden sm:block" />
          <div className="h-4 w-16 rounded bg-muted animate-shimmer hidden xl:block" />
          <div className="h-4 w-16 rounded bg-muted animate-shimmer hidden xl:block" />
          <div className="h-4 w-24 rounded bg-muted animate-shimmer hidden md:block" />
          <div className="h-4 w-24 rounded bg-muted animate-shimmer hidden lg:block" />
        </div>
      ))}
    </div>
  );
}

export function ProjectsLandingShell() {
  const router = useRouter();
  const {
    projects,
    isLoading,
    deleteProject,
    renameProject,
    refreshProjects,
    canDeleteProject,
    projectSharing,
    sharedAccess,
  } = useSavedProjects();
  const { clearActiveWorkspace } = useActiveWorkspace();
  const [shareId, setShareId] = useState<string | null>(null);
  const ownProjects = projects.filter((p) => sharedAccess(p.id) === null);
  const sharedProjects = projects.flatMap((project) => {
    const access = sharedAccess(project.id);
    return access ? [{ project, access }] : [];
  });
  const shareProject = projects.find((p) => p.id === shareId);
  const sharing = shareProject ? projectSharing(shareProject.id) : null;

  useEffect(() => {
    clearActiveWorkspace();
  }, [clearActiveWorkspace]);

  const routeToWizard = useCallback(
    (projectId: string) => {
      router.push(`/wizard/1?project=${encodeURIComponent(projectId)}`);
    },
    [router],
  );

  const handleLoadProject = useCallback(
    (id: string) => {
      // BW-D7: a brownfield workbook opens its own viewer, never the
      // greenfield wizard / ProjectWorkspace.
      const project = projects.find((p) => p.id === id);
      if (project && projectMode(project) === "brownfield") {
        router.push(`/projects/brownfield?project=${encodeURIComponent(id)}`);
        return;
      }
      routeToWizard(id);
    },
    [projects, router, routeToWizard],
  );

  return (
    <ProjectsShell
      title="Projects"
      footer={
        <>
          <div className="flex flex-wrap gap-2">
            <Link href="/projects/history">
              <Button variant="outline" size="sm">
                Run history
              </Button>
            </Link>
            <Link href="/auth/signin">
              <Button variant="outline" size="sm">
                Sign in
              </Button>
            </Link>
          </div>
          <Link href="/projects/new">
            <Button size="sm">
              <Plus className="h-4 w-4 mr-2" />
              New Project
            </Button>
          </Link>
        </>
      }
    >
      {isLoading ? (
        <LoadingSkeleton />
      ) : (
        <>
          <ProjectCardGrid
            projects={ownProjects}
            onLoadProject={handleLoadProject}
            onDeleteProject={deleteProject}
            canDeleteProject={canDeleteProject}
            canShareProject={(id) => projectSharing(id) !== null}
            onShareProject={setShareId}
            onRenameProject={renameProject}
          />
          <SharedProjectsList
            entries={sharedProjects}
            onOpen={handleLoadProject}
          />
          {shareProject && sharing && (
            <ShareDialog
              projectId={shareProject.id}
              projectName={shareProject.name}
              sharing={sharing}
              onClose={() => setShareId(null)}
            />
          )}
          <BrowserProjectsDialog onCopied={() => void refreshProjects()} />
        </>
      )}
    </ProjectsShell>
  );
}
