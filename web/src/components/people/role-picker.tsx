"use client";

import { useTranslations } from "next-intl";
import type { CatalogRole } from "@/generated/prisma/enums";

interface RolePickerProps {
  /** The roles the viewer may assign, as the server listed them. */
  roles: CatalogRole[];
  value: CatalogRole | null;
  onChange: (role: CatalogRole) => void;
}

/** Every role with what it allows, so nobody has to open a menu to compare. */
export function RolePicker({ roles, value, onChange }: RolePickerProps) {
  const t = useTranslations("people");
  const tRoles = useTranslations("catalogSettings.catalogRoles");

  return (
    <fieldset>
      <legend className="mb-2 text-sm font-medium">{t("role")}</legend>
      <div className="divide-y rounded-md border">
        {roles.map((role) => (
          <label
            key={role}
            className="flex cursor-pointer items-start gap-3 px-3 py-2.5 has-[:checked]:bg-accent"
          >
            <input
              type="radio"
              name="role"
              value={role}
              checked={role === value}
              onChange={() => onChange(role)}
              className="mt-0.5 size-4 shrink-0 accent-primary"
            />
            <span className="min-w-0 text-sm">
              <span className="block font-medium">{tRoles(role)}</span>
              <span className="block text-muted-foreground">{tRoles(`${role}Desc`)}</span>
            </span>
          </label>
        ))}
      </div>
      {!roles.includes("host") && (
        <p className="mt-2 text-xs text-muted-foreground">{t("otherRolesByAdmin")}</p>
      )}
    </fieldset>
  );
}
