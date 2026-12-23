"use client";

import { useEffect, useState } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@hexagen/ui";
import type { SavedProject } from "@hexagen/shared";
import { getCopyBrowserProjects } from "@/lib/wire.client";
import type { BrowserProjectsOffer } from "@/lib/use-cases/copy-browser-projects.use-case";

interface BrowserProjectsDialogProps {
  /** Called when at least one project may have been copied. */
  onCopied: () => void;
}

const count = (n: number): string => (n === 1 ? "1 project" : `${n} projects`);

function ProjectNames({ projects }: { projects: readonly SavedProject[] }) {
  return (
    <ul className="mt-4 max-h-48 overflow-y-auto list-disc pl-5 text-sm">
      {projects.map((project) => (
        <li key={project.id}>{project.name}</li>
      ))}
    </ul>
  );
}

/**
 * Asks a signed-in user once whether to copy the projects an earlier version
 * kept in this browser. Nothing is sent before "Copy projects" is clicked.
 */
export function BrowserProjectsDialog({
  onCopied,
}: BrowserProjectsDialogProps) {
  const [offer, setOffer] = useState<BrowserProjectsOffer | null>(null);
  const [copying, setCopying] = useState(false);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    let current = true;
    void getCopyBrowserProjects()
      .findOffer()
      .then((found) => {
        if (current) setOffer(found);
      });
    return () => {
      current = false;
    };
  }, []);

  if (offer === null) return null;

  const handleCopy = async () => {
    setCopying(true);
    const failed = await getCopyBrowserProjects().copy(offer);
    setCopying(false);
    setRetrying(failed.length > 0);
    setOffer(failed.length > 0 ? { ...offer, projects: failed } : null);
    onCopied();
  };

  const handleDecline = () => {
    getCopyBrowserProjects().decline(offer);
    setOffer(null);
  };

  return (
    <Dialog open onClose={() => setOffer(null)} dismissible={!copying}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {retrying
              ? `${count(offer.projects.length)} could not be copied`
              : "Copy projects from this browser?"}
          </DialogTitle>
          <DialogDescription>
            {retrying
              ? "They are still in this browser. You can try again now, or the next time you open this page."
              : `This browser holds ${count(offer.projects.length)} from an earlier version that your account does not have. Copy them only if they are yours. Projects already in your account do not change, and the copies in this browser stay.`}
          </DialogDescription>
        </DialogHeader>
        <ProjectNames projects={offer.projects} />
        <DialogFooter>
          <Button variant="outline" onClick={handleDecline} disabled={copying}>
            Don&apos;t copy
          </Button>
          <Button onClick={() => void handleCopy()} disabled={copying}>
            {copying ? "Copying…" : retrying ? "Try again" : "Copy projects"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
