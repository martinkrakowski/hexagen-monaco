"use client";

import type { OrgRole } from "../../../lib/platform";
import { ORG_ROLE_LABELS } from "../domain/role-labels";

interface RoleSelectProps {
  readonly label: string;
  readonly value: OrgRole;
  readonly disabled: boolean;
  readonly onChange: (role: OrgRole) => void;
}

export function RoleSelect({
  label,
  value,
  disabled,
  onChange,
}: RoleSelectProps) {
  return (
    <select
      aria-label={label}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value as OrgRole)}
      className="rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground"
    >
      {Object.entries(ORG_ROLE_LABELS).map(([role, text]) => (
        <option key={role} value={role}>
          {text}
        </option>
      ))}
    </select>
  );
}
