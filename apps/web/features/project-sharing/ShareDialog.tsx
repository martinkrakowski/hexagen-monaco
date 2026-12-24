"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FormField,
  Input,
} from "@hexagen/ui";
import type { ShareRole } from "../../lib/platform/project-shares-store";
import type { ProjectSharing } from "../../app/lib/adapters/http-saved-projects.adapter";
import {
  HttpSharesAdapter,
  type ShareEntry,
} from "../../app/lib/adapters/http-shares.adapter";

const ROLE_LABELS: Record<ShareRole, string> = {
  read: "can view",
  write: "can edit",
};

const KIND_LABELS: Record<ShareEntry["granteeType"], string> = {
  user: "person",
  org: "organisation",
  team: "team",
};

const gateway = new HttpSharesAdapter();

const entryKey = (entry: ShareEntry) =>
  `${entry.granteeType}:${entry.granteeId}`;

interface ShareDialogProps {
  readonly projectId: string;
  readonly projectName: string;
  /** What the server said the caller may do; it stays the judge. */
  readonly sharing: ProjectSharing;
  readonly onClose: () => void;
}

/** Mounted only while open. */
export function ShareDialog({
  projectId,
  projectName,
  sharing,
  onClose,
}: ShareDialogProps) {
  const { ownerId, canShare, canRevokeShare } = sharing;
  const [shares, setShares] = useState<ShareEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [handle, setHandle] = useState("");
  const [role, setRole] = useState<ShareRole>("read");
  const [confirming, setConfirming] = useState<string | null>(null);

  const reload = useCallback(async () => {
    const result = await gateway.list({ ownerId, projectId });
    if (result.success) setShares(result.value);
    else setError(result.error.message);
  }, [ownerId, projectId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const handleShare = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !handle.trim()) return;
    setBusy(true);
    setError(null);
    const result = await gateway.create(
      { ownerId, projectId },
      { grantee: handle.trim(), role },
    );
    if (result.success) {
      setHandle("");
      await reload();
    } else {
      setError(result.error.message);
    }
    setBusy(false);
  };

  const handleRevoke = async (entry: ShareEntry) => {
    setBusy(true);
    setError(null);
    const result = await gateway.revoke({ ownerId, projectId }, entry);
    if (result.success) {
      setConfirming(null);
      await reload();
    } else {
      setError(result.error.message);
    }
    setBusy(false);
  };

  return (
    <Dialog open onClose={onClose} dismissible={!busy}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share {projectName}</DialogTitle>
          <DialogDescription>
            People who can edit can change the project. They cannot delete or
            share it.
          </DialogDescription>
        </DialogHeader>

        {shares === null ? (
          !error && <p className="text-sm text-muted-foreground">Loading…</p>
        ) : shares.length === 0 ? (
          <p className="text-sm text-muted-foreground">Not shared yet.</p>
        ) : (
          <ul aria-label="Who has access" className="space-y-2">
            {shares.map((entry) => {
              const key = entryKey(entry);
              const name =
                entry.handle ?? `Unknown ${KIND_LABELS[entry.granteeType]}`;
              return (
                <li
                  key={key}
                  className="flex flex-wrap items-center justify-between gap-2 text-sm"
                >
                  <span>
                    <span className="font-medium text-foreground">{name}</span>
                    <span className="text-muted-foreground">
                      {" "}
                      ({KIND_LABELS[entry.granteeType]}){" "}
                      {ROLE_LABELS[entry.role]}
                    </span>
                  </span>
                  {!canRevokeShare ? null : confirming === key ? (
                    <span className="flex items-center gap-2">
                      <span className="text-destructive">
                        Remove this access?
                      </span>
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={busy}
                        onClick={() => void handleRevoke(entry)}
                      >
                        Confirm
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        onClick={() => setConfirming(null)}
                      >
                        Keep
                      </Button>
                    </span>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      aria-label={`Stop sharing with ${name}`}
                      onClick={() => setConfirming(key)}
                    >
                      Stop sharing
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {canShare && (
          <form
            onSubmit={(event) => void handleShare(event)}
            className="space-y-3"
          >
            <FormField
              label="Handle"
              htmlFor="share-handle"
              hint="@login, @org or @org/team"
            >
              <Input
                id="share-handle"
                value={handle}
                onChange={(e) => setHandle(e.target.value)}
                disabled={busy}
                autoComplete="off"
              />
            </FormField>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Access"
                value={role}
                disabled={busy}
                onChange={(e) => setRole(e.target.value as ShareRole)}
                className="rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
              >
                {Object.entries(ROLE_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <Button type="submit" disabled={busy || !handle.trim()}>
                Share
              </Button>
            </div>
          </form>
        )}

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
