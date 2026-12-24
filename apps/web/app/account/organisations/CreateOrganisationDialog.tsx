"use client";

import { useState } from "react";
import {
  HttpOrgsAdapter,
  ORG_SLUG_PATTERN,
} from "@/lib/adapters/http-orgs.adapter";
import { OrgNameSlugFields } from "../../../features/account-onboarding/components/OrgNameSlugFields";
import { useNameSlug } from "../../../features/account-onboarding/components/useNameSlug";
import { ConfirmDialog } from "../../../features/organisations/components/ConfirmDialog";
import type { CreateDialogProps } from "../../../features/organisations/OrganisationList";

const gateway = new HttpOrgsAdapter();

export function CreateOrganisationDialog({
  onCreated,
  onClose,
}: CreateDialogProps) {
  const { name, slug, handleNameChange, handleSlugChange } = useNameSlug();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canCreate =
    name.trim().length > 0 && ORG_SLUG_PATTERN.test(slug) && !busy;

  const create = async () => {
    if (!canCreate) return;
    setBusy(true);
    setError(null);
    const result = await gateway.createOrg({ name: name.trim(), slug });
    if (!result.success) {
      setError(result.error.message);
      setBusy(false);
      return;
    }
    await onCreated(result.value.id);
  };

  return (
    <ConfirmDialog
      title="Create organisation"
      confirmLabel="Create"
      busy={busy}
      confirmDisabled={!canCreate}
      onConfirm={() => void create()}
      onClose={onClose}
    >
      <OrgNameSlugFields
        nameLabel="Organisation name"
        name={name}
        slug={slug}
        disabled={busy}
        validationMessage={error}
        onNameChange={handleNameChange}
        onSlugChange={handleSlugChange}
        onSubmit={() => void create()}
      />
    </ConfirmDialog>
  );
}
