import { fullTitle } from "@batvision/core/books";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, List, Maximize, Minimize, SlidersHorizontal } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { buttonClass, cx, IconButton } from "../components/ui";
import type { Schemas } from "../lib/api";
import {
  canFullscreen,
  enterFullscreen,
  exitFullscreen,
  isFullscreen,
  onFullscreenChange,
} from "../player/fullscreen";

type OpenBook = Schemas["OpenBook"];

/** Where the back button goes: the series, or the book's own page. */
export function backTo(book: Schemas["BookSummary"]) {
  return book.series_id
    ? ({ to: "/books/series/$id", params: { id: String(book.series_id) } } as const)
    : ({ to: "/books/$id", params: { id: String(book.id) } } as const);
}

/** Preferences kept on this device, merged over the defaults. */
export function useStored<T extends object>(key: string, defaults: T) {
  const [value, setValue] = useState<T>(() => {
    try {
      return { ...defaults, ...JSON.parse(localStorage.getItem(key) ?? "{}") };
    } catch {
      return defaults;
    }
  });
  const update = (change: Partial<T>) => {
    const next = { ...value, ...change };
    setValue(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Private mode: just not remembered.
    }
  };
  return [value, update] as const;
}

/** The size of an element, followed as it changes. */
export function useSize() {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useEffect(() => {
    if (!element) return;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [setElement, size, element] as const;
}

export type Panel = "settings" | "contents" | null;

export type Keys = {
  left: () => void;
  right: () => void;
  next: () => void;
  previous: () => void;
  first: () => void;
  last: () => void;
};

/** The screen around the pages: title, settings, contents, position, keyboard. */
export function ReaderFrame({
  open,
  shown,
  background,
  settings,
  contents,
  footer,
  keys,
  children,
}: {
  open: OpenBook;
  /** Whether the bars are on screen. */
  shown: boolean;
  background?: string;
  settings: ReactNode;
  contents?: (close: () => void) => ReactNode;
  footer: ReactNode;
  keys: Keys;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const root = useRef<HTMLDivElement>(null);
  const [panel, setPanel] = useState<Panel>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenAvailable, setFullscreenAvailable] = useState(false);

  useEffect(() => {
    if (root.current) setFullscreenAvailable(canFullscreen(root.current));
    return onFullscreenChange(document, null, () => setFullscreen(isFullscreen(document)));
  }, []);
  useEffect(() => {
    if (!shown) setPanel(null);
  }, [shown]);
  // The page behind must not scroll with the reader's gestures.
  useEffect(() => {
    const before = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = before;
    };
  }, []);
  useEffect(() => {
    const before = document.title;
    document.title = `${fullTitle(t, open.book)} · BatVision`;
    return () => {
      document.title = before;
    };
  }, [open.book, t]);

  const toggleFullscreen = useCallback(() => {
    if (isFullscreen(document)) exitFullscreen(document);
    else if (root.current) enterFullscreen(root.current);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "Escape") {
        if (panel) setPanel(null);
        else void navigate(backTo(open.book));
        return;
      }
      const target = e.target as HTMLElement | null;
      // The position bar and the settings keep their own keys, and a button its space bar.
      if (panel || target?.closest("input")) return;
      if (e.key === " " && target?.closest("button, a")) return;
      const action = {
        ArrowLeft: keys.left,
        ArrowRight: keys.right,
        ArrowDown: keys.next,
        ArrowUp: keys.previous,
        PageDown: keys.next,
        PageUp: keys.previous,
        " ": e.shiftKey ? keys.previous : keys.next,
        Home: keys.first,
        End: keys.last,
        f: toggleFullscreen,
      }[e.key];
      if (!action) return;
      e.preventDefault();
      action();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panel, keys, navigate, open.book, toggleFullscreen]);

  const bar =
    "absolute inset-x-0 z-30 flex items-center gap-2 bg-black/85 px-3 text-fg backdrop-blur-xl transition duration-200 sm:px-5";
  return (
    <div
      ref={root}
      className="fixed inset-0 z-50 overflow-hidden bg-black"
      style={{ background }}
      data-testid="reader"
    >
      {children}
      {panel ? (
        <button
          type="button"
          aria-label={t("common.close")}
          onClick={() => setPanel(null)}
          className="absolute inset-0 z-20 bg-black/40"
        />
      ) : null}
      <header
        inert={!shown}
        className={cx(
          bar,
          "top-0 h-14 pt-[env(safe-area-inset-top)]",
          shown ? "" : "-translate-y-full opacity-0",
        )}
      >
        <Link
          {...backTo(open.book)}
          aria-label={t("common.back")}
          className="flex size-10 shrink-0 items-center justify-center rounded-full transition hover:bg-white/10"
        >
          <ArrowLeft className="size-5" />
        </Link>
        <p className="min-w-0 flex-1 truncate font-semibold">{fullTitle(t, open.book)}</p>
        {contents ? (
          <IconButton
            label={t("reader.contents")}
            onClick={() => setPanel(panel === "contents" ? null : "contents")}
          >
            <List className="size-5" />
          </IconButton>
        ) : null}
        <IconButton
          label={t("reader.settings")}
          onClick={() => setPanel(panel === "settings" ? null : "settings")}
        >
          <SlidersHorizontal className="size-5" />
        </IconButton>
        {fullscreenAvailable ? (
          <IconButton label={t("reader.fullscreen")} onClick={toggleFullscreen}>
            {fullscreen ? <Minimize className="size-5" /> : <Maximize className="size-5" />}
          </IconButton>
        ) : null}
      </header>
      {panel ? (
        <section
          aria-label={t(panel === "settings" ? "reader.settings" : "reader.contents")}
          className="absolute right-2 top-16 z-30 max-h-[calc(100dvh-9rem)] w-[min(22rem,calc(100vw-1rem))] overflow-y-auto rounded-2xl border border-line bg-surface p-4 text-fg shadow-2xl sm:right-5"
        >
          {panel === "settings" ? (
            <div className="space-y-5">{settings}</div>
          ) : (
            contents?.(() => setPanel(null))
          )}
        </section>
      ) : null}
      <footer
        inert={!shown}
        className={cx(
          bar,
          "bottom-0 min-h-14 pb-[env(safe-area-inset-bottom)]",
          shown ? "" : "translate-y-full opacity-0",
        )}
      >
        {footer}
      </footer>
    </div>
  );
}

/** A setting with a few choices, all in view. */
export function Choice<T extends string>({
  label,
  hint,
  value,
  options,
  onChange,
}: {
  label: string;
  hint?: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="border-0 p-0">
      <legend className="mb-2 text-sm font-semibold">{label}</legend>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            aria-pressed={o.value === value}
            onClick={() => onChange(o.value)}
            className={cx(
              "cursor-pointer rounded-full px-3 py-1.5 text-sm font-medium transition",
              o.value === value
                ? "bg-accent text-accent-ink"
                : "bg-surface-3 text-muted hover:text-fg",
            )}
          >
            {o.label}
          </button>
        ))}
      </div>
      {hint ? <p className="mt-2 text-xs text-faint">{hint}</p> : null}
    </fieldset>
  );
}

/** The position in the book. Dragged, it moves once it settles: pages don't all load. */
export function PositionBar({
  value,
  max,
  reversed,
  text,
  onMove,
}: {
  value: number;
  max: number;
  /** Right to left: the start is on the right. */
  reversed?: boolean;
  text: (value: number) => string;
  onMove: (value: number) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<number | null>(null);
  const move = useRef(onMove);
  move.current = onMove;
  useEffect(() => {
    if (draft === null) return;
    const timer = setTimeout(() => {
      move.current(draft);
      setDraft(null);
    }, 200);
    return () => clearTimeout(timer);
  }, [draft]);
  const shown = draft ?? value;
  return (
    <>
      <input
        type="range"
        dir={reversed ? "rtl" : "ltr"}
        min={0}
        max={max}
        value={shown}
        aria-label={t("reader.position")}
        aria-valuetext={text(shown)}
        onChange={(e) => setDraft(Number(e.target.value))}
        className="h-8 min-w-0 flex-1 cursor-pointer accent-accent"
      />
      <span
        data-testid="reader-position"
        className="shrink-0 whitespace-nowrap text-sm tabular-nums text-muted"
      >
        {text(shown)}
      </span>
    </>
  );
}

/**
 * What turns the pages, over them: the sides go to the previous or next page, the middle
 * shows the controls. Swipes too, unless the page is zoomed in: they then move around it.
 */
export function TapZones({
  onLeft,
  onRight,
  onMiddle,
  onPoint,
  leftIsNext,
  byPanel,
}: {
  /** Without sides (scrolling), the middle takes the whole surface. */
  onLeft?: () => void;
  onRight?: () => void;
  onMiddle: () => void;
  /** Asked first what's under a click (a link); true when it took care of it. */
  onPoint?: (x: number, y: number) => boolean;
  leftIsNext?: boolean;
  /** Panel by panel, taps mostly go on: that side takes half of the screen. */
  byPanel?: boolean;
}) {
  const { t } = useTranslation();
  const start = useRef<{ x: number; y: number } | null>(null);
  const swiped = useRef(false);
  const zoomed = () => (window.visualViewport?.scale ?? 1) > 1.05;
  const zone = (label: string, action: () => void, className: string) => (
    <button
      type="button"
      tabIndex={-1}
      aria-label={label}
      // Keeps the keyboard for the page: no focus, no ring.
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => {
        if (swiped.current) return;
        if (onPoint?.(e.clientX, e.clientY)) return;
        if (zoomed()) onMiddle();
        else action();
      }}
      className={cx("h-full cursor-default outline-none", className)}
    />
  );
  const side = (next: boolean) =>
    zone(
      t(
        byPanel
          ? next
            ? "reader.nextPanel"
            : "reader.previousPanel"
          : next
            ? "reader.nextPage"
            : "reader.previousPage",
      ),
      (next === !!leftIsNext ? onLeft : onRight) ?? onMiddle,
      byPanel ? (next ? "w-1/2" : "w-1/4") : "w-[30%]",
    );
  return (
    <div
      className="absolute inset-0 z-10 flex select-none"
      onPointerDown={() => {
        swiped.current = false;
      }}
      onTouchStart={(e) => {
        const touch = e.touches[0];
        start.current =
          e.touches.length === 1 && touch && !zoomed()
            ? { x: touch.clientX, y: touch.clientY }
            : null;
      }}
      onTouchEnd={(e) => {
        const from = start.current;
        const touch = e.changedTouches[0];
        start.current = null;
        if (!from || !touch || !onLeft || !onRight) return;
        const [dx, dy] = [touch.clientX - from.x, touch.clientY - from.y];
        if (Math.abs(dx) < 45 || Math.abs(dx) < 1.5 * Math.abs(dy)) return;
        // Like turning a sheet: pulled to the left, what's on the right comes.
        swiped.current = true;
        (dx < 0 ? onRight : onLeft)();
      }}
    >
      {onLeft ? side(!!leftIsNext) : null}
      {zone(t("reader.toggleControls"), onMiddle, "flex-1")}
      {onRight ? side(!leftIsNext) : null}
    </div>
  );
}

/** After the last page: the next volume, or back. */
export function EndCard({ open, className }: { open: OpenBook; className?: string }) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="reader-end"
      className={cx(
        "flex flex-col items-center justify-center gap-6 bg-bg p-8 text-center text-fg",
        className,
      )}
    >
      <p className="text-2xl font-bold">{t("reader.finished")}</p>
      <div className="flex flex-wrap justify-center gap-3">
        {open.next_id ? (
          <Link
            to="/read/$id"
            params={{ id: String(open.next_id) }}
            className={buttonClass({ variant: "primary", size: "lg" })}
          >
            {t("reader.nextVolume")}
          </Link>
        ) : null}
        <Link {...backTo(open.book)} className={buttonClass({ size: "lg" })}>
          {t("reader.backToBook")}
        </Link>
      </div>
    </div>
  );
}
