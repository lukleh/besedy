"use client";

import { useId, useState } from "react";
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
import { Button, buttonVariants } from "@/components/ui/button";
import { ApiError, fetchJson } from "@/lib/api/fetch-json";
import { formatRelativeTime } from "@/lib/date-format";
import {
  useIsChangingPeople,
  usePeopleChange,
  type Person,
  type Viewer,
} from "./people-data";

/** Letting somebody in needs no question, everything else does. */
type Question = "block" | "makeAdmin" | "removeAdmin" | "delete";
type Change = Question | "unblock" | "activate";

interface AccountPartProps {
  catalogId: string;
  person: Person;
  account: NonNullable<Person["account"]>;
  viewer: Viewer;
  onDone: (message: string) => void;
}

/** The account itself, apart from access to the catalog. For system administrators. */
export function AccountPart({ catalogId, person, account, viewer, onDone }: AccountPartProps) {
  const t = useTranslations("people.account");
  const tPeople = useTranslations("people");
  const locale = useLocale();
  const titleId = useId();
  // The question stays after closing, or the dialog would be empty while it fades.
  const [question, setQuestion] = useState<Question>("block");
  const [isAsking, setIsAsking] = useState(false);
  const isBusy = useIsChangingPeople(catalogId);

  const name = person.name ?? person.email ?? tPeople("noName");

  const change = usePeopleChange<Change>(catalogId, {
    change: (what) => {
      const path = `/api/admin/users/${person.userId}`;
      const send = (method: string, body: object) => ({
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      switch (what) {
        case "block":
          return fetchJson(path, send("PATCH", { status: "BLOCKED" }));
        case "unblock":
        case "activate":
          return fetchJson(path, send("PATCH", { status: "ACTIVE" }));
        case "makeAdmin":
          return fetchJson(`${path}/admin-role`, send("PUT", { isAdmin: true }));
        case "removeAdmin":
          return fetchJson(`${path}/admin-role`, { method: "DELETE" });
        case "delete":
          return fetchJson(path, { method: "DELETE" });
      }
    },
    onSuccess: (_result, what) => onDone(t(`done.${what}`, { name })),
  });

  const ask = (next: Question) => {
    setQuestion(next);
    setIsAsking(true);
  };

  // The server refuses to delete somebody whom events still refer to.
  const hasEvents =
    change.variables === "delete" &&
    change.error instanceof ApiError &&
    change.error.status === 409;

  const when = (time: string | null) => (time ? formatRelativeTime(time, locale) : "none");

  return (
    <section aria-labelledby={titleId} className="space-y-3 rounded-md border p-3">
      <h3 id={titleId} className="text-sm font-medium">
        {t("title")}
      </h3>
      <div className="space-y-1 text-sm text-muted-foreground">
        {account.isSuperadmin ? (
          <p>{t("isSuperadmin")}</p>
        ) : (
          account.isAdmin && <p>{t("isAdmin")}</p>
        )}
        {account.status === "PENDING" && <p>{t("isInactive")}</p>}
        <p>{t("created", { when: formatRelativeTime(account.createdAt, locale) })}</p>
        <p>{t("lastActivity", { when: when(account.lastActivityAt) })}</p>
        <p>{t("lastPlayed", { when: when(account.lastPlayedAt) })}</p>
      </div>

      {!isBusy && change.isError && (
        <p role="alert" className="text-sm text-destructive">
          {hasEvents
            ? t("hasEvents", { blocked: person.isBlocked ? "yes" : "no" })
            : tPeople("saveFailed")}
        </p>
      )}

      {person.userId !== viewer.userId && !account.isSuperadmin && (
        <div className="flex flex-wrap gap-2 [&>button]:max-sm:h-11">
          {account.status === "PENDING" && (
            <Button
              type="button"
              variant="outline"
              disabled={isBusy}
              onClick={() => change.mutate("activate")}
            >
              {change.isPending && change.variables === "activate" && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              {t("activate")}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={isBusy}
            onClick={() => (person.isBlocked ? change.mutate("unblock") : ask("block"))}
          >
            {change.isPending && change.variables !== "activate" && (
              <Loader2 className="h-4 w-4 animate-spin" />
            )}
            {person.isBlocked ? t("unblock") : t("ask.block.action")}
          </Button>
          {viewer.isSuperadmin && (
            <Button
              type="button"
              variant="outline"
              disabled={isBusy}
              onClick={() => ask(account.isAdmin ? "removeAdmin" : "makeAdmin")}
            >
              {t(account.isAdmin ? "ask.removeAdmin.action" : "ask.makeAdmin.action")}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            className="text-destructive hover:text-destructive"
            disabled={isBusy}
            onClick={() => ask("delete")}
          >
            {t("ask.delete.action")}
          </Button>
        </div>
      )}

      <AlertDialog open={isAsking} onOpenChange={setIsAsking}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t(`ask.${question}.title`)}</AlertDialogTitle>
            <AlertDialogDescription className="[overflow-wrap:anywhere]">
              {t(`ask.${question}.text`, {
                name,
                hasRole: person.role !== null && person.state !== "removed" ? "yes" : "no",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="[&>button]:max-sm:h-11">
            <AlertDialogCancel>{tPeople("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => change.mutate(question)}
              className={
                question === "makeAdmin" ? undefined : buttonVariants({ variant: "destructive" })
              }
            >
              {t(`ask.${question}.action`)}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
