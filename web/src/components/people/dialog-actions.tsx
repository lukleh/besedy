import type { ReactNode } from "react";

/**
 * Keeps the buttons in view while a long form scrolls behind them, together
 * with what went wrong, which would otherwise be hidden behind them.
 */
export function DialogActions({ error, children }: { error?: ReactNode; children: ReactNode }) {
  return (
    <div className="sticky -bottom-6 -mx-6 -mb-6 flex flex-wrap justify-end gap-2 border-t bg-background px-6 py-4 [&>button]:max-sm:h-11">
      {error && (
        <p role="alert" className="w-full text-sm text-destructive">
          {error}
        </p>
      )}
      {children}
    </div>
  );
}
