"use client";

import { useId, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";

interface PageSectionProps {
  title: string;
  description?: string;
  children: ReactNode;
}

/** One part of an administration page: a heading, a line about it and a box. */
export function PageSection({ title, description, children }: PageSectionProps) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="space-y-3">
      <div>
        <h2 id={id} className="text-lg font-bold">{title}</h2>
        {description && <p className="text-sm text-muted-foreground">{description}</p>}
      </div>
      <div className="space-y-4 rounded-xl border p-4 sm:p-5">{children}</div>
    </section>
  );
}

/** A part that is rarely needed. What is inside loads when it is opened. */
export function FoldedSection({ title, description, children }: PageSectionProps) {
  const id = useId();
  const [isOpen, setIsOpen] = useState(false);
  return (
    <section className="rounded-xl border">
      <h2>
        <button
          type="button"
          aria-expanded={isOpen}
          aria-controls={id}
          onClick={() => setIsOpen(!isOpen)}
          className="flex min-h-14 w-full items-center gap-3 rounded-xl px-4 py-3 text-left hover:bg-accent sm:px-5"
        >
          <span className="min-w-0 flex-1">
            <span className="block text-lg font-bold">{title}</span>
            {description && (
              <span className="block text-sm font-normal text-muted-foreground">{description}</span>
            )}
          </span>
          <ChevronRight className={cn("h-4 w-4 shrink-0 transition-transform", isOpen && "rotate-90")} />
        </button>
      </h2>
      <div id={id} hidden={!isOpen} className="space-y-4 border-t p-4 sm:p-5">
        {isOpen && children}
      </div>
    </section>
  );
}
