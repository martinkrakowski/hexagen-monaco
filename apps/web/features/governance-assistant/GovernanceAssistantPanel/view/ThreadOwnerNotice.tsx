"use client";

import { Alert } from "@hexagen/ui";

export function ThreadOwnerNotice({
  notice,
}: {
  notice: "unconfirmed" | "not-saved";
}) {
  return notice === "unconfirmed" ? (
    <Alert tone="warning" title="Checking your sign-in">
      <p>
        The conversation opens once your sign-in is confirmed. This is retried
        automatically.
      </p>
    </Alert>
  ) : (
    <Alert tone="warning" title="This conversation is not being saved">
      <p>Copy anything you want to keep before you reload or leave.</p>
    </Alert>
  );
}
