/*
 * Ported from nanoMuse (vendor/nanomuse-web/web/src/components/MuseHeader.tsx, GPL-3.0-or-later):
 * Muse's page header — the face centred, the name in a small tag hanging off the chin with what
 * the companion is doing as its second line, and a round button in each top corner. The face is
 * our pet; the colors are the companion's (the om-* tokens alias its theme).
 */
import type { ReactNode, Ref } from "react";

import { cn } from "@/lib/utils";

export function MuseHeader({
  face,
  name,
  statusLine,
  statusTone = "muted",
  spinning = false,
  badge,
  onAvatar,
  leading,
  trailing,
  under,
  scrim = false,
  className,
  headerRef,
  faceBadge,
}: {
  /** A control on the face's corner (the pen). */
  faceBadge?: ReactNode;
  /** Measured by the screen: content scrolls under the header. */
  headerRef?: Ref<HTMLElement>;
  /** The companion's face, already sized. */
  face: ReactNode;
  name: string;
  statusLine?: string | null;
  /** The second line's color: muted at rest, accent while working or waiting. */
  statusTone?: "muted" | "accent";
  /** A small spinner before the status line. */
  spinning?: boolean;
  /** A count on the face's shoulder (approvals waiting). */
  badge?: number;
  onAvatar?: () => void;
  leading?: ReactNode;
  trailing?: ReactNode;
  /** Under the tag (the goal banner on the chat). */
  under?: ReactNode;
  /** A shade over a list that scrolls under the header (the chat), instead of the canvas color. */
  scrim?: boolean;
  className?: string;
}) {
  return (
    <header
      ref={headerRef}
      className={cn("relative shrink-0 pb-1", scrim ? "c-fade-top pointer-events-none" : "bg-om-bg", className)}
      style={{ paddingTop: "max(0.25rem, env(safe-area-inset-top))" }}
    >
      <div className="flex flex-col items-center px-16">
        <div className="relative">
          <button
            type="button"
            onClick={onAvatar}
            aria-label={`${name}${statusLine ? `，${statusLine}` : ""}`}
            className="pointer-events-auto relative rounded-full transition-transform duration-150 ease-out active:scale-95 motion-reduce:transition-none"
          >
            {face}
            {badge !== undefined && badge > 0 && (
              <span className="pointer-events-none absolute -right-0.5 top-0 flex h-[18px] min-w-[18px] items-center justify-center rounded-full border-2 border-om-bg bg-om-danger px-1 text-[10.5px] font-bold text-white">
                {badge}
              </span>
            )}
          </button>
          {/* Beside the face, not inside its button: the pen (改名字 / 换形象). */}
          {faceBadge}
        </div>
        {/* The single-row tag rides up over the chin so the floating header stays compact (<12% viewport height). */}
        <div className="relative z-10 -mt-2.5 flex min-h-[30px] flex-col items-center">
          <MuseNamePill name={name} statusLine={statusLine} statusTone={statusTone} spinning={spinning} onClick={onAvatar} />
          {under && <div className="pointer-events-auto mt-1.5 flex w-full max-w-md items-center">{under}</div>}
        </div>
      </div>
      {leading && (
        <div className="pointer-events-auto absolute left-4" style={{ top: "max(0.375rem, env(safe-area-inset-top))" }}>
          {leading}
        </div>
      )}
      {trailing && (
        <div className="pointer-events-auto absolute right-4 flex items-center gap-2" style={{ top: "max(0.375rem, env(safe-area-inset-top))" }}>
          {trailing}
        </div>
      )}
    </header>
  );
}

/** Muse's name tag: frosted glass pill with name and subtle live status indicator. */
export function MuseNamePill({
  name,
  statusLine,
  statusTone = "muted",
  spinning = false,
  onClick,
}: {
  name: string;
  statusLine?: string | null;
  statusTone?: "muted" | "accent";
  spinning?: boolean;
  onClick?: () => void;
}) {
  const inner = (
    <span className="flex max-w-[260px] items-center gap-1.5">
      <span className="truncate text-[13.5px] font-medium leading-[18px] text-om-fg">{name}</span>
      {statusLine && (
        <span
          className={cn(
            "flex min-w-0 items-center gap-1 text-[11.5px] leading-[16px]",
            statusTone === "accent" ? "text-om-accent" : "text-om-muted",
          )}
          aria-live="polite"
        >
          <span className="opacity-45" aria-hidden="true">·</span>
          {spinning ? (
            <span className="h-2.5 w-2.5 shrink-0 animate-spin rounded-full border-[1.5px] border-current border-t-transparent motion-reduce:animate-none" />
          ) : (
            <span
              className="h-1.5 w-1.5 shrink-0 rounded-full"
              style={{
                background:
                  statusTone === "accent"
                    ? "var(--c-primary)"
                    : statusLine === "在线"
                      ? "var(--c-online)"
                      : "var(--c-text-muted)",
              }}
              aria-hidden="true"
            />
          )}
          <span className="truncate">{statusLine}</span>
        </span>
      )}
    </span>
  );
  const cls = cn(
    "pointer-events-auto c-float inline-flex items-center rounded-full px-3 py-1",
    onClick &&
      "c-pressable transition-transform duration-150 ease-out [@media(hover:hover)]:hover:-translate-y-px active:scale-[0.98] motion-reduce:transition-none",
  );
  return onClick ? (
    <button type="button" onClick={onClick} className={cls} tabIndex={-1} aria-hidden="true">
      {inner}
    </button>
  ) : (
    <div className={cls}>{inner}</div>
  );
}

/** Muse's corner button: frosted glass disc with soft hover lift and crisp rim in light & dark themes. */
export function MuseRoundButton({
  onClick,
  label,
  children,
  dot = false,
  className,
  expanded,
}: {
  onClick: () => void;
  label: string;
  children: ReactNode;
  /** A small accent dot at the top right (something is waiting behind it). */
  dot?: boolean;
  className?: string;
  /** For a button that opens a menu. */
  expanded?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      aria-haspopup={expanded === undefined ? undefined : "menu"}
      aria-expanded={expanded}
      className={cn(
        "c-float c-pressable relative flex h-11 w-11 items-center justify-center rounded-full text-om-fg transition-transform duration-150 ease-out [@media(hover:hover)]:hover:-translate-y-px active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--c-primary)] motion-reduce:transition-none",
        className,
      )}
    >
      {children}
      {dot && <span className="absolute right-[3px] top-[3px] h-[9px] w-[9px] rounded-full border-[1.5px] border-om-surface bg-om-accent" />}
    </button>
  );
}

/** Muse's big left-aligned page title (目标), the same size as the other tabs' titles. */
export function MusePageTitle({ children, className }: { children: ReactNode; className?: string }) {
  return <h1 className={cn("px-5 pb-1.5 pt-1.5 text-[32px] font-bold leading-tight", className)}>{children}</h1>;
}
