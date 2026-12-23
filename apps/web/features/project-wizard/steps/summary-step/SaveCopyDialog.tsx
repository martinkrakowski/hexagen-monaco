"use client";

import { useEffect, useState, type FormEvent } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@hexagen/ui";

import { getActiveTenantId } from "@/lib/active-tenant";
import { HttpOrgsAdapter } from "@/lib/adapters/http-orgs.adapter";

interface SaveCopyDialogProps {
  suggestedName: string;
  /** Name of the saved project being copied, when there is one. */
  sourceName?: string;
  /** Answers why nothing was saved, or null once the copy is open. */
  onSave: (name: string, tenantId: string | null) => Promise<string | null>;
  onClose: () => void;
}

/** The name of where the copy is saved; `null` is the personal workspace. */
function useTenantName(tenantId: string | null): string {
  const [orgName, setOrgName] = useState<string | null>(null);
  useEffect(() => {
    if (tenantId === null) return;
    let cancelled = false;
    void new HttpOrgsAdapter().listOrgs().then((result) => {
      if (cancelled || !result.success) return;
      const org = result.value.find((o) => o.id === tenantId);
      if (org) setOrgName(org.name);
    });
    return () => {
      cancelled = true;
    };
  }, [tenantId]);
  if (tenantId === null) return "your personal workspace";
  return orgName ?? "the selected organisation";
}

/** Mounted while open, so every opening starts from the suggested name. */
export function SaveCopyDialog({
  suggestedName,
  sourceName,
  onSave,
  onClose,
}: SaveCopyDialogProps) {
  const [tenantId] = useState(getActiveTenantId);
  const tenantName = useTenantName(tenantId);
  const [name, setName] = useState(suggestedName);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isSaving || !name.trim()) return;
    setIsSaving(true);
    setError(null);
    const failure = await onSave(name.trim(), tenantId);
    if (failure === null) {
      onClose();
      return;
    }
    setError(failure);
    setIsSaving(false);
  };

  return (
    <Dialog open onClose={onClose} dismissible={!isSaving}>
      <DialogContent>
        <form onSubmit={(event) => void handleSubmit(event)}>
          <DialogHeader>
            <DialogTitle>Save as copy</DialogTitle>
            <DialogDescription>
              {`The copy is saved in ${tenantName}.`}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3 py-2 text-sm">
            <label className="block space-y-1">
              <span className="text-muted-foreground">Name</span>
              <input
                type="text"
                value={name}
                onChange={(event) => setName(event.target.value)}
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-foreground"
              />
            </label>
            {sourceName && (
              <p className="text-muted-foreground">
                {`Unsaved changes on this page go into the copy. ${sourceName} stays as last saved.`}
              </p>
            )}
            <p className="text-muted-foreground">
              The GitHub link, sharing, run history, conversation and files
              edited in the code view are not copied.
            </p>
            {error && (
              <p
                role="alert"
                className="rounded-md bg-destructive/10 px-3 py-2 text-destructive"
              >
                {error}
              </p>
            )}
          </div>

          <DialogFooter>
            <button
              type="button"
              onClick={onClose}
              disabled={isSaving}
              className="px-4 py-2 text-sm font-medium text-foreground bg-muted hover:bg-muted/80 rounded-md transition-colors border border-input disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSaving || !name.trim()}
              className="px-4 py-2 text-sm font-bold text-primary-foreground bg-primary hover:bg-primary/90 rounded-md shadow-sm transition-colors disabled:opacity-50"
            >
              {isSaving ? "Saving..." : "Save copy"}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
