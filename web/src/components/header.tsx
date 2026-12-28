"use client";

import Link from "next/link";
import { useTranslations } from "next-intl";
import { Bookmark, ClipboardCheck, Download, Shield, Mail, WifiOff } from "lucide-react";
import { BesedyMark } from "@/components/besedy-mark";
import { openSupportEmail } from "@/lib/support-email";
import { useSession } from "@/contexts/session-context";
import { useAdminStatus } from "@/hooks/use-admin-status";
import { useArchive } from "@/hooks/use-archive";
import { useCatalogAccessSummary } from "@/hooks/use-catalog-access-summary";
import { useCatalogRouteState } from "@/hooks/use-catalog-route-state";
import { useDownloadManager } from "@/hooks/use-downloads";
import { useReturnHref } from "@/hooks/use-return-href";
import { useOnlineStatus } from "@/hooks/use-online-status";
import { ThemeToggle } from "@/components/theme-toggle";
import { TextSizeToggle } from "@/components/text-size-toggle";
import { LanguageSwitcher } from "@/components/language-switcher";
import { UserMenu } from "@/components/auth/user-menu";
import { NotificationBell } from "@/components/notifications/notification-bell";
import { UpdateIndicator } from "@/components/update-indicator";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CircularBackLink } from "@/components/navigation/circular-back-control";
import { spravaEntry } from "@/lib/access/sprava-pages";
import { DOWNLOADS_PATH } from "@/lib/offline/cache-names";

interface HeaderProps {
  /**
   * The session is being requested again after a reconnect; keep the account
   * area empty until it settles.
   */
  sessionRecovering?: boolean;
}

export function Header({ sessionRecovering = false }: HeaderProps = {}) {
  const t = useTranslations();
  const { session, isPending: sessionPending } = useSession();
  const { hydrated: downloadsHydrated, records: downloads } = useDownloadManager();
  const { isOnline } = useOnlineStatus();
  const isSignedIn = !!session?.user;
  // Offline the catalog list opens the Downloads library itself, and a
  // signed-out listener has nothing else, so there Downloads is home.
  const route = useCatalogRouteState({
    downloadsIsHome:
      !isOnline || (!isSignedIn && !sessionPending && !sessionRecovering),
    offline: !isOnline,
  });

  // Don't show app navigation on auth pages
  const isAuthPage = route.isAuthPage;
  // The session-free local shell cannot learn who is signed in while offline,
  // and no page knows it while the client session request is still pending.
  // Offering sign-in and the signed-out appearance toggles in either state
  // would be misleading, so the account area is left empty until the answer
  // is known.
  const sessionUnknown =
    !isSignedIn && (!isOnline || sessionPending || sessionRecovering);
  const hasDownloads = downloadsHydrated && downloads.length > 0;
  // The badge counts only what plays offline. Hydration has already turned
  // completed packages whose audio is gone into retryable errors.
  const downloadCount = downloadsHydrated
    ? downloads.filter((record) => record.status === "complete").length
    : 0;
  const downloadCountLabel = downloadCount > 99 ? "99+" : String(downloadCount);
  const downloadsLabel =
    downloadCount > 0
      ? `${t("nav.downloads")} (${downloadCountLabel})`
      : t("nav.downloads");
  const downloadsHref = useReturnHref(DOWNLOADS_PATH);
  const bookmarksHref = useReturnHref("/bookmarks");

  const { data: archive } = useArchive({ enabled: !isAuthPage && isSignedIn });
  const effectiveCatalogId = archive?.id ?? null;

  // Who may open the correction overview
  const { data: catalogAccess } = useCatalogAccessSummary(effectiveCatalogId, {
    enabled: !isAuthPage,
  });
  const sprava = spravaEntry(useAdminStatus().spravaPages);
  const spravaHref = useReturnHref(sprava?.href ?? "/admin");
  const correctionOverviewHref = useReturnHref(`/catalog/${effectiveCatalogId}/correction`);

  return (
    <>
      <header data-app-header className="fixed top-0 left-0 right-0 z-50 w-full border-b border-foreground/35 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 safe-top">
        <div className="w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex h-14 items-center overflow-hidden">
          {/* Logo */}
          {route.backTargetUrl ? (
            <CircularBackLink
              href={route.backTargetUrl}
              label={route.backTargetLabel}
              className="mr-3 sm:mr-6"
              testId="header-back"
            />
          ) : (
            <Link href="/" className="mr-3 sm:mr-6 flex min-h-9 min-w-9 items-center justify-center gap-2 shrink-0" aria-label="Besedy home">
              <BesedyMark className="h-6 w-auto" aria-hidden="true" />
              <span className="font-bold hidden sm:inline">Besedy</span>
            </Link>
          )}

          {/* Administration - for everyone who can open any of its pages */}
          {!isAuthPage && sprava && (
            <Button
              variant="ghost"
              size="sm"
              asChild
              className="hidden md:flex landscape-mobile:hidden min-w-0 shrink gap-1.5"
            >
              <Link href={spravaHref} data-testid="header-sprava">
                <span className="truncate">{t(`admin.${sprava.titleKey}`)}</span>
                <Shield className="h-4 w-4" />
              </Link>
            </Button>
          )}

          {/* Correction overview - for everyone who corrects */}
          {!isAuthPage && effectiveCatalogId && catalogAccess?.canViewCorrectionOverview && (
            <Button
              variant="ghost"
              size="sm"
              asChild
              className="hidden md:flex landscape-mobile:hidden min-w-0 shrink gap-1.5"
            >
              <Link href={correctionOverviewHref} data-testid="header-correction-overview">
                <span className="truncate">{t("nav.correction")}</span>
                <ClipboardCheck className="h-4 w-4" />
              </Link>
            </Button>
          )}

          {/* Spacer */}
          <div className="flex-1" />

          {/* Notifications, Update, Support & User Menu */}
          <div className="flex items-center gap-1 sm:gap-2 shrink-0">
            {!isAuthPage && <NotificationBell />}
            {!isAuthPage && <UpdateIndicator />}
            {/* The single app-level connectivity indicator. It never blocks
                the page; it explains why network-only actions are missing and
                leads to the local library. */}
            {!isOnline && (
              <Button variant="ghost" size="icon" asChild>
                <Link
                  href={downloadsHref}
                  title={t("offline.offlineMode")}
                  aria-label={t("offline.offlineMode")}
                  data-testid="offline-indicator"
                >
                  <WifiOff className="h-5 w-5" aria-hidden="true" />
                </Link>
              </Button>
            )}
            {/* Bookmarks live on the server, so they need a signed-in session
                and a connection. */}
            {!isAuthPage && isSignedIn && isOnline && (
              <Button variant="ghost" size="icon" asChild>
                <Link
                  href={bookmarksHref}
                  title={t("nav.bookmarks")}
                  aria-label={t("nav.bookmarks")}
                  data-testid="header-bookmarks"
                >
                  <Bookmark className="h-5 w-5" aria-hidden="true" />
                </Link>
              </Button>
            )}
            {/* Downloads is reachable while signed in, and while the session-free
                local shell holds downloads for this device. */}
            {!isAuthPage && (isSignedIn || hasDownloads) && (
              <Button variant="ghost" size="icon" asChild>
                <Link
                  href={downloadsHref}
                  className="relative"
                  title={downloadsLabel}
                  aria-label={downloadsLabel}
                  data-testid="header-downloads"
                >
                  <Download className="h-5 w-5" aria-hidden="true" />
                  {downloadCount > 0 && (
                    <Badge
                      className="absolute -top-1 -right-1 flex h-5 min-w-5 items-center justify-center border border-background bg-foreground px-1 text-xs text-background"
                      aria-hidden="true"
                      data-testid="downloads-badge"
                    >
                      {downloadCountLabel}
                    </Badge>
                  )}
                </Link>
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon"
              onClick={openSupportEmail}
              title={t("nav.contactSupport")}
            >
              <Mail className="h-5 w-5" />
              <span className="sr-only">{t("nav.contactSupport")}</span>
            </Button>
            {/* Show appearance toggles when not signed in (otherwise they're in user menu) */}
            {!isSignedIn && !sessionUnknown && (
              <>
                <LanguageSwitcher />
                <TextSizeToggle />
                <ThemeToggle />
              </>
            )}
            {!sessionUnknown && <UserMenu />}
          </div>
        </div>
      </header>
    </>
  );
}
