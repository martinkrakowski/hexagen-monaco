"use client";

import { FormField, Input } from "@hexagen/ui";
import { ORG_SLUG_PATTERN } from "@/lib/adapters/http-orgs.adapter";

interface OrgNameSlugFieldsProps {
  readonly nameLabel: string;
  readonly name: string;
  readonly slug: string;
  readonly disabled: boolean;
  readonly validationMessage: string | null;
  readonly onNameChange: (name: string) => void;
  readonly onSlugChange: (slug: string) => void;
  readonly onSubmit: () => void;
}

/** The name and slug inputs of every "create organisation" form. */
export function OrgNameSlugFields({
  nameLabel,
  name,
  slug,
  disabled,
  validationMessage,
  onNameChange,
  onSlugChange,
  onSubmit,
}: OrgNameSlugFieldsProps) {
  const slugShapeMessage =
    slug.length > 0 && !ORG_SLUG_PATTERN.test(slug)
      ? "Use 2–40 lowercase letters, digits or hyphens, starting and ending with a letter or digit."
      : undefined;
  const submitOnEnter = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") onSubmit();
  };

  return (
    <div className="space-y-6">
      <FormField label={nameLabel} htmlFor="org-name">
        <Input
          id="org-name"
          value={name}
          onChange={(e) => onNameChange(e.target.value)}
          onKeyDown={submitOnEnter}
          placeholder="Acme Robotics"
          disabled={disabled}
          autoFocus
        />
      </FormField>

      <FormField
        label="Slug"
        htmlFor="org-slug"
        hint="Suggested from the name until you edit it."
        validationMessage={slugShapeMessage ?? validationMessage ?? undefined}
      >
        <Input
          id="org-slug"
          value={slug}
          onChange={(e) => onSlugChange(e.target.value)}
          onKeyDown={submitOnEnter}
          placeholder="acme-robotics"
          disabled={disabled}
        />
      </FormField>
    </div>
  );
}
