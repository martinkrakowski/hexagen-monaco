"use client";

import { Alert } from "@hexagen/ui";

export function ThreadKeptOnDeviceNotice() {
  return (
    <Alert
      tone="warning"
      title="This conversation was changed on another device"
    >
      <p>
        The two copies could not be put together. Your entries are saved on this
        device only. Ask another question or open the conversation again to
        retry.
      </p>
    </Alert>
  );
}
