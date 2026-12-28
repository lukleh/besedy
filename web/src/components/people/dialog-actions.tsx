import type { ReactNode } from "react";

/** Keeps the buttons in view while a long form scrolls behind them. */
export function DialogActions({ children }: { children: ReactNode }) {
  return (
    <div className="sticky -bottom-6 -mx-6 -mb-6 flex flex-wrap justify-end gap-2 border-t bg-background px-6 py-4">
      {children}
    </div>
  );
}
