"use client";

import { useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { CatalogRole } from "@/generated/prisma/enums";
import { ApiError, fetchJson } from "@/lib/api/fetch-json";
import { emailsMatch } from "@/lib/email";
import { DialogActions } from "./dialog-actions";
import { usePeopleChange, type PeoplePermissions, type Person } from "./people-data";
import { RolePicker } from "./role-picker";
import { WelcomeMessage } from "./welcome-message";

interface AddPersonDialogProps {
  catalogId: string;
  people: Person[];
  /** Whether `people` can be relied on to tell who is already there. */
  isCurrent: boolean;
  permissions: PeoplePermissions;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  /** An address already known when the dialog opens. */
  initialEmail?: string;
  /** Leads from an address that is already in the list to that person. */
  onOpenPerson: (person: Person) => void;
}

export function AddPersonDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  initialEmail,
  ...props
}: AddPersonDialogProps) {
  // How many people were added in a row; a new number starts an empty form.
  const [round, setRound] = useState(0);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AddPersonForm
          key={round}
          {...props}
          initialEmail={round === 0 ? initialEmail : undefined}
          onAddAnother={() => setRound(round + 1)}
          onClose={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}

function AddPersonForm({
  catalogId,
  people,
  isCurrent,
  permissions,
  initialEmail = "",
  onOpenPerson,
  onAddAnother,
  onClose,
}: Omit<AddPersonDialogProps, "open" | "onOpenChange" | "onCloseAutoFocus"> & {
  onAddAnother: () => void;
  onClose: () => void;
}) {
  const t = useTranslations("people");
  const tRoles = useTranslations("catalogSettings.catalogRoles");
  const [email, setEmail] = useState(initialEmail);
  const [role, setRole] = useState<CatalogRole>(permissions.manageableRoles[0]);
  const [note, setNote] = useState("");

  const address = email.trim().toLowerCase();

  const add = usePeopleChange(catalogId, {
    change: () =>
      fetchJson(`/api/catalogs/${catalogId}/pending-catalog-grants`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: address, role, message: note.trim() || undefined }),
      }),
  });

  if (add.isSuccess) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>{t("add.doneTitle")}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {t("add.done", { email: address, role: tRoles(role) })}
          </DialogDescription>
        </DialogHeader>
        <WelcomeMessage email={address} />
        <DialogActions>
          <Button type="button" variant="outline" disabled={!isCurrent} onClick={onAddAnother}>
            {t("add.another")}
          </Button>
          <Button type="button" onClick={onClose}>
            {t("add.close")}
          </Button>
        </DialogActions>
      </>
    );
  }

  const known = people.find((person) => person.email && emailsMatch(person.email, address));

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!known) add.mutate();
  };

  const errorStatus = add.error instanceof ApiError ? add.error.status : null;

  return (
    <form onSubmit={submit}>
      {/* What is on the way must not change: the confirmation repeats it. */}
      <fieldset disabled={add.isPending} className="flex min-w-0 flex-col gap-4">
        <DialogHeader>
          <DialogTitle>{t("add.title")}</DialogTitle>
          <DialogDescription>{t("add.description")}</DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <Label htmlFor="person-email">{t("email")}</Label>
          <Input
            id="person-email"
            type="email"
            autoComplete="off"
            required
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              add.reset();
            }}
          />
          {known && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted p-3 text-sm">
              <span className="min-w-0 [overflow-wrap:anywhere]">
                {t(`add.known.${known.state}`, {
                  name: known.name ?? known.email ?? "",
                  role: known.role ? tRoles(known.role) : "",
                })}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!isCurrent}
                onClick={() => onOpenPerson(known)}
              >
                {t("add.openKnown")}
              </Button>
            </div>
          )}
        </div>

        <RolePicker roles={permissions.manageableRoles} value={role} onChange={setRole} />

        <div className="space-y-2">
          <Label htmlFor="person-note">{t("note")}</Label>
          <Textarea
            id="person-note"
            rows={2}
            maxLength={500}
            placeholder={t("notePlaceholder")}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </div>

        <DialogActions
          error={
            add.isError &&
            (errorStatus === 403
              ? t("add.adminOnly")
              : errorStatus === 409
                ? t("add.conflict")
                : t("saveFailed"))
          }
        >
          <Button type="button" variant="outline" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button type="submit" disabled={add.isPending || !address || !!known}>
            {add.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
            {t("add.submit")}
          </Button>
        </DialogActions>
      </fieldset>
    </form>
  );
}
