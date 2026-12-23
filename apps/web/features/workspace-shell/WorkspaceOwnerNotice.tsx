"use client";

import { Alert } from "@hexagen/ui";

/** Says why the editor is closed, or that what is typed is not being saved. */
export function WorkspaceOwnerNotice({
  unconfirmed,
  notSaving,
}: {
  unconfirmed: boolean;
  notSaving: boolean;
}) {
  if (unconfirmed) {
    return (
      <Alert tone="warning" title="Checking your sign-in">
        <p>
          The files stay closed until your sign-in is confirmed. This is retried
          automatically; you can also sign in again.
        </p>
      </Alert>
    );
  }
  if (!notSaving) return null;
  return (
    <Alert tone="warning" title="Your changes are not being saved">
      <p>Copy anything you want to keep before you reload or leave.</p>
    </Alert>
  );
}
