"use client";

import { useState, type FormEvent } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Loader2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { useSession } from "@/contexts/session-context";
import { fetchJson } from "@/lib/api/fetch-json";
import { formatRelativeTime } from "@/lib/date-format";
import type { GrantableExtraPermission } from "@/lib/policy/catalog-permissions";
import { DialogActions } from "./dialog-actions";
import { usePeopleChange, type PeoplePermissions, type Person } from "./people-data";
import { RolePicker } from "./role-picker";
import { WelcomeMessage } from "./welcome-message";

interface PersonDialogProps {
  catalogId: string;
  person: Person | null;
  open: boolean;
  permissions: PeoplePermissions;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
  /** Called with what was done once the server has confirmed it. */
  onDone: (message: string) => void;
}

/**
 * One person: everybody who may open the list sees the same facts, and the
 * parts the server lets the viewer change are fields instead of text.
 */
export function PersonDialog({
  person,
  open,
  onClose,
  onCloseAutoFocus,
  ...props
}: PersonDialogProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        {person && <PersonDetail key={person.key} person={person} onClose={onClose} {...props} />}
      </DialogContent>
    </Dialog>
  );
}

function PersonDetail({
  catalogId,
  person,
  permissions,
  onClose,
  onDone,
}: Omit<PersonDialogProps, "open" | "onCloseAutoFocus"> & { person: Person }) {
  const t = useTranslations("people");
  const tRoles = useTranslations("catalogSettings.catalogRoles");
  const tExtras = useTranslations("catalogSettings.extraPermissions");
  const locale = useLocale();
  const { session } = useSession();

  const [role, setRole] = useState(person.role);
  const [extras, setExtras] = useState(person.extraPermissions);
  const [name, setName] = useState(person.name ?? "");
  const [note, setNote] = useState(person.notes ?? "");
  const [confirmingRemoval, setConfirmingRemoval] = useState(false);

  const isRemoved = person.state === "removed";
  const displayName = person.name ?? person.email ?? t("noName");
  const nameChanged = name.trim() !== (person.name ?? "");
  const isChanged =
    role !== person.role ||
    note.trim() !== (person.notes ?? "") ||
    nameChanged ||
    [...extras].sort().join() !== [...person.extraPermissions].sort().join();

  const accessPath = `/api/catalogs/${catalogId}/access`;
  const pendingPath = `/api/catalogs/${catalogId}/pending-catalog-grants/${encodeURIComponent(person.pendingId ?? "")}`;

  const save = usePeopleChange(catalogId, {
    change: () => {
      // The server keeps extras it does not let anybody grant, and refuses them here.
      const extraPermissions = extras.filter((extra) =>
        permissions.grantableExtraPermissions.includes(extra as GrantableExtraPermission)
      );
      const headers = { "Content-Type": "application/json" };
      if (person.pendingId !== null) {
        return fetchJson(pendingPath, {
          method: "PUT",
          headers,
          body: JSON.stringify({ role, extraPermissions, notes: note.trim() || null }),
        });
      }
      const grant = {
        role,
        extraPermissions,
        notes: note.trim(),
        userName: nameChanged ? name.trim() : undefined,
      };
      return isRemoved
        ? fetchJson(accessPath, {
            method: "POST",
            headers,
            body: JSON.stringify({ userId: person.userId, ...grant }),
          })
        : fetchJson(`${accessPath}/${person.userId}`, {
            method: "PUT",
            headers,
            body: JSON.stringify(grant),
          });
    },
    onSuccess: () => onDone(t(isRemoved ? "restored" : "saved", { name: name.trim() || displayName })),
  });

  const remove = usePeopleChange(catalogId, {
    change: () =>
      fetchJson(person.pendingId !== null ? pendingPath : `${accessPath}/${person.userId}`, {
        method: "DELETE",
      }),
    onSuccess: () => onDone(t("removed", { name: displayName })),
  });

  const isBusy = save.isPending || remove.isPending;

  const facts = (
    <div className="space-y-1 text-sm text-muted-foreground">
      <p>
        {t("addedWhen", {
          when: formatRelativeTime(person.addedAt, locale),
          by: person.addedBy ?? "none",
        })}
      </p>
      {isRemoved && person.removedAt && (
        <p>
          {t("removedWhen", {
            when: formatRelativeTime(person.removedAt, locale),
            by: person.removedBy ?? "none",
          })}
        </p>
      )}
      {person.isBlocked && <p>{t("state.blocked")}</p>}
    </div>
  );

  const removeButton = person.canRevoke && !isRemoved && (
    <Button
      type="button"
      variant="outline"
      className="mr-auto text-destructive hover:text-destructive"
      disabled={isBusy}
      onClick={() => setConfirmingRemoval(true)}
    >
      {remove.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
      {t("remove")}
    </Button>
  );

  const failure = !isBusy && (save.isError || remove.isError) && t("saveFailed");

  const extraLabel = (extra: string) =>
    tExtras.has(extra) ? tExtras(extra as GrantableExtraPermission) : extra;

  return (
    <>
      <DialogHeader>
        <DialogTitle className="pr-6 [overflow-wrap:anywhere]">{displayName}</DialogTitle>
        <DialogDescription className="[overflow-wrap:anywhere]">
          {person.name ? person.email : t(`stateOf.${person.state}`)}
        </DialogDescription>
      </DialogHeader>

      {person.canManage ? (
        <form
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          {/* What is on the way must not change: the page says it was saved. */}
          <fieldset disabled={isBusy} className="flex min-w-0 flex-col gap-4">
            {facts}
            {person.pendingId !== null && person.email && <WelcomeMessage email={person.email} />}

            <RolePicker roles={permissions.manageableRoles} value={role} onChange={setRole} />

            {permissions.canManageExtras && (
              <fieldset>
                <legend className="mb-2 text-sm font-medium">{t("extras")}</legend>
                <div className="divide-y rounded-md border">
                  {permissions.grantableExtraPermissions.map((extra) => (
                    <label
                      key={extra}
                      className="flex cursor-pointer items-start gap-3 px-3 py-2.5 text-sm"
                    >
                      <Checkbox
                        className="mt-0.5"
                        checked={extras.includes(extra)}
                        onCheckedChange={(checked) =>
                          setExtras(
                            checked === true
                              ? [...extras, extra]
                              : extras.filter((item) => item !== extra)
                          )
                        }
                      />
                      <span className="min-w-0">
                        <span className="block font-medium">{extraLabel(extra)}</span>
                        <span className="block text-muted-foreground">{tExtras(`${extra}Desc`)}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}

            {person.userId !== null && (
              <div className="space-y-2">
                <Label htmlFor="person-name">{t("name")}</Label>
                <Input
                  id="person-name"
                  maxLength={100}
                  required={person.name !== null}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </div>
            )}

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

            <DialogActions error={failure}>
              {removeButton}
              <Button type="submit" disabled={isBusy || (!isRemoved && !isChanged)}>
                {save.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                {isRemoved ? t("restore") : t("save")}
              </Button>
            </DialogActions>
          </fieldset>
        </form>
      ) : (
        <>
          {facts}
          <dl className="space-y-3 text-sm">
            <div>
              <dt className="text-muted-foreground">{t("role")}</dt>
              <dd className="font-medium">{tRoles(person.role)}</dd>
              <dd>{tRoles(`${person.role}Desc`)}</dd>
            </div>
            {person.extraPermissions.length > 0 && (
              <div>
                <dt className="text-muted-foreground">{t("extras")}</dt>
                {person.extraPermissions.map((extra) => (
                  <dd key={extra}>{extraLabel(extra)}</dd>
                ))}
              </div>
            )}
            {person.notes && (
              <div>
                <dt className="text-muted-foreground">{t("note")}</dt>
                <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{person.notes}</dd>
              </div>
            )}
          </dl>
          <p className="rounded-md bg-muted p-3 text-sm">
            {person.userId !== null && person.userId === session?.user?.id
              ? t("readOnly.self")
              : t("readOnly.adminOnly")}
          </p>
          <DialogActions error={failure}>
            {removeButton}
            <Button type="button" variant="outline" disabled={isBusy} onClick={onClose}>
              {t("close")}
            </Button>
          </DialogActions>
        </>
      )}

      <AlertDialog open={confirmingRemoval} onOpenChange={setConfirmingRemoval}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("removeTitle")}</AlertDialogTitle>
            <AlertDialogDescription className="[overflow-wrap:anywhere]">
              {person.pendingId !== null
                ? t("removeWaiting", { name: displayName })
                : t(person.canManage ? "removeActive" : "removeActiveByHost", { name: displayName })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => remove.mutate()}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {t("remove")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
