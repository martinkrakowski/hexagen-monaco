"use client";

import { useState, type FormEvent } from "react";
import { Button, FormField, Input } from "@hexagen/ui";
import type { OrgRole } from "../../../lib/platform";
import { RoleSelect } from "./RoleSelect";

interface InviteFormProps {
  readonly busy: boolean;
  /** Resolves true once the invitation is recorded. */
  readonly onInvite: (githubLogin: string, role: OrgRole) => Promise<boolean>;
}

export function InviteForm({ busy, onInvite }: InviteFormProps) {
  const [login, setLogin] = useState("");
  const [role, setRole] = useState<OrgRole>("member");

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !login.trim()) return;
    if (await onInvite(login.trim(), role)) setLogin("");
  };

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3">
      <FormField
        label="GitHub login"
        htmlFor="invite-login"
        hint="They join the next time they sign in with GitHub."
      >
        <Input
          id="invite-login"
          value={login}
          onChange={(e) => setLogin(e.target.value)}
          disabled={busy}
          autoComplete="off"
        />
      </FormField>
      <div className="flex flex-wrap items-center gap-2">
        <RoleSelect
          label="Role for the invitation"
          value={role}
          disabled={busy}
          onChange={setRole}
        />
        <Button type="submit" disabled={busy || !login.trim()}>
          Invite
        </Button>
      </div>
    </form>
  );
}
