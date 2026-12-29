import { type Fit, fitPages, spreadOf, spreads } from "@batvision/core/books";
import { ImageOff } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../components/ui";
import { api, call, type Schemas } from "../lib/api";
import { errorText } from "../lib/errors";
import { showToast } from "../lib/toast";
import { Choice, EndCard, PositionBar, ReaderFrame, TapZones, useSize, useStored } from "./frame";
import { useProgress } from "./useProgress";

type Layout = "auto" | "single" | "double" | "scroll";

/** Comics and manga: images, one or two to a screen, or one under the other (webtoons). */
export function ComicReader({
  open,
  onReload,
}: {
  open: Schemas["OpenBook"];
  /** Asks for fresh page addresses: they expire after a day or two. */
  onReload: () => void;
}) {
  const { t } = useTranslation();
  const { pages, book } = open;
  const report = useProgress(book.id);
  const [prefs, setPrefs] = useStored<{ layout: Layout; fit: Fit }>("bv.reader.comic", {
    layout: "auto",
    fit: "page",
  });
  const [rightToLeft, setRightToLeft] = useState(open.right_to_left);
  const [page, setPage] = useState(() => Math.min(open.section, pages.length - 1));
  const [ended, setEnded] = useState(false);
  const [shown, setShown] = useState(true);
  const [setStage, screen, stage] = useSize();
  const scrolling = prefs.layout === "scroll";
  const double =
    prefs.layout === "double" || (prefs.layout === "auto" && screen.width > screen.height);
  const groups = useMemo(() => spreads(pages, double && !scrolling), [pages, double, scrolling]);
  const at = spreadOf(groups, page);
  const group = groups[at] ?? [];
  const lastPage = pages.length - 1;

  const src = useCallback((n: number) => `${open.pages_url}/${n}`, [open.pages_url]);

  /** Shows a spread and saves it. Past the last one, the end. */
  const go = useCallback(
    (to: number) => {
      if (to < 0) return;
      const next = groups[to];
      if (!next) {
        report({ section: lastPage, finished: true });
        setEnded(true);
        return;
      }
      setEnded(false);
      setPage(next[0] ?? 0);
      report({ section: next.at(-1) ?? 0 });
    },
    [groups, lastPage, report],
  );
  const turn = useCallback(
    (step: 1 | -1) => {
      setShown(false);
      go(ended ? groups.length - 1 : at + step);
    },
    [go, at, ended, groups.length],
  );

  // The next pages and the previous ones, ready ahead.
  const ahead = useRef<HTMLImageElement[]>([]);
  useEffect(() => {
    if (scrolling) return;
    const near = [at + 1, at + 2, at + 3, at - 1].flatMap((g) => groups[g] ?? []);
    ahead.current = near.map((n) => {
      const image = new Image();
      image.src = src(n);
      // Decoded too, so that turning the page shows it at once. A failure shows then.
      image.decode().catch(() => {});
      return image;
    });
  }, [at, groups, scrolling, src]);

  // A new page is read from its top.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on each new spread
  useEffect(() => {
    if (!scrolling) stage?.scrollTo(0, 0);
  }, [at, stage, scrolling]);

  // ---- Scrolling ------------------------------------------------------------------------

  const column = Math.min(screen.width, prefs.fit === "width" ? screen.width : 900);
  const tops = useMemo(() => {
    let top = 0;
    return pages.map((p) => {
      const start = top;
      top += fitPages([p], { width: column, height: 0 }, "width")[0]?.height ?? 0;
      return start;
    });
  }, [pages, column]);
  const current = useRef(page);
  current.current = page;
  // Back to the same page when the layout or the width changes.
  useLayoutEffect(() => {
    if (scrolling && column > 0) stage?.scrollTo(0, tops[current.current] ?? 0);
  }, [scrolling, column, stage, tops]);
  const onScroll = () => {
    if (!scrolling || !stage) return;
    const end = stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 4;
    const past = tops.findIndex((top) => top > stage.scrollTop + 2);
    const now = end || past < 0 ? lastPage : Math.max(0, past - 1);
    if (now === page) return;
    setPage(now);
    report({ section: now });
  };
  const scrollBy = (screens: number) =>
    stage?.scrollBy({ top: screens * stage.clientHeight * 0.85, behavior: "smooth" });

  const jump = (to: number) => {
    if (scrolling) stage?.scrollTo(0, tops[to] ?? 0);
    else go(spreadOf(groups, to));
  };

  // ---------------------------------------------------------------------------------------

  const setDirection = (rtl: boolean) => {
    setRightToLeft(rtl);
    call(
      api.PUT("/api/books/{id}/direction", {
        params: { path: { id: book.id } },
        body: { right_to_left: rtl },
      }),
    ).catch((e) => showToast(errorText(t, e)));
  };

  const next = () => (scrolling ? scrollBy(1) : turn(1));
  const previous = () => (scrolling ? scrollBy(-1) : turn(-1));
  const left = rightToLeft ? next : previous;
  const right = rightToLeft ? previous : next;
  const sizes = fitPages(
    group.flatMap((n) => pages[n] ?? []),
    screen,
    prefs.fit,
  );
  const shownPages = group.map((n, i) => ({ n, size: sizes[i] }));
  if (rightToLeft) shownPages.reverse();

  return (
    <ReaderFrame
      open={open}
      shown={shown}
      keys={{
        left,
        right,
        next,
        previous,
        first: () => jump(0),
        last: () => jump(lastPage),
      }}
      settings={
        <>
          <Choice
            label={t("reader.layout")}
            value={prefs.layout}
            onChange={(layout) => setPrefs({ layout })}
            options={[
              { value: "auto", label: t("reader.layoutAuto") },
              { value: "single", label: t("reader.layoutSingle") },
              { value: "double", label: t("reader.layoutDouble") },
              { value: "scroll", label: t("reader.layoutScroll") },
            ]}
          />
          <Choice
            label={t("reader.fit")}
            value={prefs.fit}
            onChange={(fit) => setPrefs({ fit })}
            options={[
              { value: "page", label: t("reader.fitPage") },
              { value: "width", label: t("reader.fitWidth") },
            ]}
          />
          <Choice
            label={t("reader.direction")}
            hint={book.series_id ? t("reader.directionHint") : undefined}
            value={rightToLeft ? "rtl" : "ltr"}
            onChange={(d) => setDirection(d === "rtl")}
            options={[
              { value: "ltr", label: t("reader.leftToRight") },
              { value: "rtl", label: t("reader.rightToLeft") },
            ]}
          />
        </>
      }
      footer={
        <PositionBar
          value={page}
          max={lastPage}
          reversed={rightToLeft && !scrolling}
          text={(n) => t("reader.pageOf", { page: n + 1, total: pages.length })}
          onMove={jump}
        />
      }
    >
      <div
        ref={setStage}
        onScroll={onScroll}
        className="absolute inset-0 overflow-y-auto overflow-x-hidden"
      >
        {scrolling ? (
          <>
            <div className="relative">
              {pages.map((p, n) => {
                const [size] = fitPages([p], { width: column, height: 0 }, "width");
                return (
                  <PageImage
                    key={n}
                    src={src(n)}
                    n={n}
                    size={size}
                    lazy
                    onReload={onReload}
                    className="mx-auto"
                  />
                );
              })}
              <TapZones onMiddle={() => setShown((s) => !s)} />
            </div>
            <EndCard open={open} className="min-h-[60dvh]" />
          </>
        ) : ended ? (
          <EndCard open={open} className="min-h-full" />
        ) : (
          <div className="relative flex min-h-full items-center justify-center">
            {shownPages.map(({ n, size }) => (
              <PageImage key={n} src={src(n)} n={n} size={size} onReload={onReload} />
            ))}
            <TapZones
              onLeft={left}
              onRight={right}
              onMiddle={() => setShown((s) => !s)}
              leftIsNext={rightToLeft}
            />
          </div>
        )}
      </div>
    </ReaderFrame>
  );
}

/** A page at its size on screen, before it loads: nothing moves when it does. */
function PageImage({
  src,
  n,
  size,
  lazy,
  onReload,
  className = "",
}: {
  src: string;
  n: number;
  size?: { width: number; height: number };
  lazy?: boolean;
  onReload: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const style = { width: size?.width, height: size?.height };
  if (failed === src) {
    return (
      <div
        role="alert"
        style={style}
        className={`relative z-20 flex shrink-0 flex-col items-center justify-center gap-3 bg-surface text-center text-sm text-muted ${className}`}
      >
        <ImageOff className="size-7" />
        {t("reader.pageError")}
        <Button
          size="sm"
          onClick={() => {
            setFailed(null);
            setAttempt(attempt + 1);
            onReload();
          }}
        >
          {t("common.retry")}
        </Button>
      </div>
    );
  }
  return (
    <img
      key={attempt}
      src={src}
      alt={t("reader.pageOf", { page: n + 1, total: "" }).replace(/\s*\/\s*$/, "")}
      data-page={n}
      loading={lazy ? "lazy" : "eager"}
      draggable={false}
      style={style}
      onError={() => setFailed(src)}
      className={`block max-w-none shrink-0 bg-surface ${className}`}
    />
  );
}
