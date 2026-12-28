"use client";

import { useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  Users,
  LayoutDashboard,
  Menu,
  X,
  ChevronRight,
  Activity,
  GitCommit,
  Library,
  MapPin,
  Upload,
  ClipboardCheck,
  UserCog,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { fetchJson } from "@/lib/api/fetch-json";
import { SPRAVA_PAGES, type SpravaPageId } from "@/lib/access/sprava-pages";
import { SESSION_STATIC_QUERY_PROFILE } from "@/lib/query/profiles";

interface VersionInfo {
  commit: string;
  commitShort: string;
  webVersion: string;
  buildTime: string | null;
  environment: string;
}

const PAGE_ICONS: Record<SpravaPageId, LucideIcon> = {
  overview: LayoutDashboard,
  people: Users,
  users: UserCog,
  ingest: Upload,
  corrections: ClipboardCheck,
  lookups: MapPin,
  catalog: Library,
  operations: Activity,
};

function VersionDisplay() {
  const { data: version } = useQuery<VersionInfo>({
    queryKey: ["version"],
    queryFn: () => fetchJson<VersionInfo>("/api/version"),
    ...SESSION_STATIC_QUERY_PROFILE,
  });

  if (!version || version.commit === "unknown") {
    return null;
  }

  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <GitCommit className="h-3 w-3" />
      <span
        className="font-mono"
        title={`Commit: ${version.commit}\nWeb: ${version.webVersion}\n${version.buildTime ? `Built: ${version.buildTime}` : ""}`}
      >
        {version.commitShort}
      </span>
    </div>
  );
}

function Sidebar({ pageIds, onNavigate }: { pageIds: SpravaPageId[]; onNavigate: () => void }) {
  const pathname = usePathname();
  const t = useTranslations("admin");

  return (
    <nav className="space-y-1" aria-label={t("title")}>
      {SPRAVA_PAGES.filter((item) => pageIds.includes(item.id)).map((item) => {
        const Icon = PAGE_ICONS[item.id];
        const isActive =
          item.href === "/admin"
            ? pathname === "/admin"
            : pathname.startsWith(item.href) ||
              // One entry of the history belongs there too.
              (item.id === "operations" && pathname.startsWith("/admin/audit/"));

        return (
          <Link
            key={item.href}
            href={item.href}
            onClick={onNavigate}
            aria-current={isActive ? "page" : undefined}
            className={cn(
              "flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors",
              isActive
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-muted hover:text-foreground"
            )}
          >
            <Icon className="h-4 w-4" />
            {t(item.titleKey)}
          </Link>
        );
      })}
    </nav>
  );
}

function Breadcrumb({ pageIds }: { pageIds: SpravaPageId[] }) {
  const pathname = usePathname();
  const t = useTranslations("admin");
  const segments = pathname.split("/").filter(Boolean);

  const getTitle = (segment: string): string => {
    if (segment === "admin") return t("title");
    // One entry of the history keeps its own address below /admin/audit.
    if (segment === "audit") return t("nav.operations");
    const page = SPRAVA_PAGES.find(({ href }) => href === `/admin/${segment}`);
    return page ? t(page.titleKey) : segment;
  };

  return (
    <nav className="flex min-w-0 items-center gap-1 text-sm text-muted-foreground">
      {segments.map((segment, index) => {
        const href = "/" + segments.slice(0, index + 1).join("/");
        const isLast = index === segments.length - 1;
        const title = getTitle(segment);
        // Some people have no overview, so their first crumb is only a name.
        const isOpen = SPRAVA_PAGES.some((page) => page.href === href && pageIds.includes(page.id));

        return (
          <span key={href} className={cn("flex items-center gap-1", isLast ? "min-w-0" : "shrink-0")}>
            {index > 0 && <ChevronRight className="h-4 w-4 shrink-0" />}
            {isLast ? (
              <span className="truncate text-foreground font-medium">{title}</span>
            ) : isOpen ? (
              <Link href={href} className="hover:text-foreground">
                {title}
              </Link>
            ) : (
              <span>{title}</span>
            )}
          </span>
        );
      })}
    </nav>
  );
}

export default function AdminLayoutClient({
  pageIds,
  children,
}: {
  pageIds: SpravaPageId[];
  children: React.ReactNode;
}) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const t = useTranslations("admin");

  // A menu with a single entry leads nowhere else.
  if (pageIds.length === 1) {
    return (
      <div className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8">{children}</div>
    );
  }

  return (
    <div className="flex min-h-[calc(100vh-3.5rem)]">
      {/* Mobile sidebar overlay */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-40 bg-background/80 backdrop-blur-sm lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-50 w-64 transform border-r bg-background transition-transform duration-200 ease-in-out lg:static lg:z-auto lg:translate-x-0",
          sidebarOpen ? "translate-x-0" : "-translate-x-full"
        )}
      >
        <div className="flex h-14 items-center justify-between border-b px-4 lg:hidden">
          <span className="font-semibold">{t("title")}</span>
          <Button
            variant="ghost"
            size="icon"
            aria-label={t("closeMenu")}
            onClick={() => setSidebarOpen(false)}
          >
            <X className="h-5 w-5" />
          </Button>
        </div>
        <div className="flex flex-col h-[calc(100%-3.5rem)] lg:h-full">
          <div className="min-h-0 flex-1 overflow-y-auto p-4 lg:overflow-visible">
            <h2 className="mb-4 hidden text-lg font-semibold lg:block">{t("title")}</h2>
            <Sidebar pageIds={pageIds} onNavigate={() => setSidebarOpen(false)} />
          </div>
          <div className="p-4 border-t">
            <VersionDisplay />
          </div>
        </div>
      </aside>

      {/* Main content */}
      <div className="flex-1 min-w-0 overflow-hidden">
        {/* Mobile header */}
        <header className="flex h-14 items-center gap-4 border-b px-4 lg:px-6">
          <Button
            variant="ghost"
            size="icon"
            className="lg:hidden"
            aria-label={t("openMenu")}
            onClick={() => setSidebarOpen(true)}
          >
            <Menu className="h-5 w-5" />
          </Button>
          <Breadcrumb pageIds={pageIds} />
        </header>

        {/* Page content */}
        <div className="p-4 lg:p-6">{children}</div>
      </div>
    </div>
  );
}
