import { bookProgress, chapterOf, pageAt, placeAt } from "@batvision/core/books";
import {
  buildDocument,
  countPages,
  type EpubLayout,
  linkTarget,
  readerStyle,
  STYLE_ID,
  TEXT_SIZES,
  THEMES,
  type Theme,
} from "@batvision/core/epub";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AArrowDown, AArrowUp, ChevronLeft, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, cx, IconButton, LoadError, Spinner } from "../components/ui";
import type { Schemas } from "../lib/api";
import { Choice, EndCard, PositionBar, ReaderFrame, TapZones, useSize, useStored } from "./frame";
import { useProgress } from "./useProgress";

type Place = {
  /** Which document, and how far in it (0 to 1: 1 is its last screen). */
  section: number;
  fraction: number;
  /** An element to go to, once the document is laid out. */
  fragment?: string;
};

/** What the browser made of a document. */
type Laid = {
  section: number;
  /** Screen pages, or 1 when scrolling. */
  count: number;
  /** Height of the whole document when scrolling. */
  height: number;
  rightToLeft: boolean;
};

const documentQuery = (url: string) => ({
  queryKey: ["epub-document", url],
  queryFn: async () => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`document: ${response.status}`);
    return response.text();
  },
  staleTime: Number.POSITIVE_INFINITY,
});

const SCALE = 1000;

/**
 * Ebooks: a document at a time, in an iframe where nothing of the book can run. In pages,
 * the text runs in columns and the reader slides from one screen to the next.
 */
export function EpubReader({
  open,
  content,
  onReload,
}: {
  open: Schemas["OpenBook"];
  content: Schemas["EpubContent"];
  /** Asks for fresh addresses: they expire after a day or two. */
  onReload: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { documents, sizes, toc } = content;
  const lastSection = documents.length - 1;
  const report = useProgress(open.book.id);
  const [prefs, setPrefs] = useStored<{ layout: EpubLayout; theme: Theme; size: number }>(
    "bv.reader.epub",
    { layout: "pages", theme: "dark", size: 110 },
  );
  const [place, setPlace] = useState<Place>(() => ({
    section: Math.min(open.section, lastSection),
    fraction: open.section_progress,
  }));
  const [laid, setLaid] = useState<Laid | null>(null);
  const [loads, setLoads] = useState(0);
  const [ended, setEnded] = useState(false);
  const [shown, setShown] = useState(true);
  const [setStage, screen, stage] = useSize();
  const frame = useRef<HTMLIFrameElement>(null);
  /** The reader moved: the position is worth saving once the page is known. */
  const moved = useRef(false);

  const scrolling = prefs.layout === "scroll";
  const url = documents[place.section] ?? "";
  const text = useQuery(documentQuery(url));
  const html = useMemo(
    () =>
      text.data === undefined
        ? null
        : buildDocument(text.data, new URL(url, window.location.href).href),
    [text.data, url],
  );
  useEffect(() => {
    const after = documents[place.section + 1];
    if (after) void qc.prefetchQuery(documentQuery(after));
  }, [documents, place.section, qc]);

  const ready = laid?.section === place.section;
  const count = ready ? laid.count : 1;
  const page = pageAt(place.fraction, count);
  const { width, height } = screen;
  const css = readerStyle({ ...prefs, width, height });

  // Lays the document out, again when the screen or the settings change.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `loads` says the iframe has a new document
  useLayoutEffect(() => {
    const doc = frame.current?.contentDocument;
    const style = doc?.getElementById(STYLE_ID);
    if (!doc?.body || !style || !width || !height) return;
    let gone = false;
    const lay = () => {
      if (gone) return;
      style.textContent = css;
      doc.body.style.transform = "";
      const rightToLeft = doc.defaultView?.getComputedStyle(doc.body).direction === "rtl";
      const box = doc.body.getBoundingClientRect();
      const next: Laid = {
        section: place.section,
        count: scrolling ? 1 : countPages(doc.documentElement.scrollWidth, width),
        height: Math.max(height, Math.ceil(box.height)),
        rightToLeft,
      };
      if (place.fragment) {
        const target =
          doc.getElementById(place.fragment) ?? doc.getElementsByName(place.fragment)[0];
        const at = target?.getBoundingClientRect();
        const found = !at
          ? 0
          : scrolling
            ? at.top / next.height
            : Math.floor((rightToLeft ? width - at.right : at.left) / width + 1e-3) / next.count;
        setPlace({ section: place.section, fraction: Math.min(1, Math.max(0, found)) });
      }
      setLaid(next);
    };
    lay();
    // The book's fonts change every line.
    void doc.fonts?.ready.then(lay);
    return () => {
      gone = true;
    };
  }, [loads, css, scrolling, width, height, place.section, place.fragment]);

  // Slides to the page.
  useLayoutEffect(() => {
    const body = frame.current?.contentDocument?.body;
    if (!body || !ready || scrolling) return;
    body.style.transform = `translateX(${(laid.rightToLeft ? 1 : -1) * page * width}px)`;
  }, [ready, laid, scrolling, page, width]);
  const fraction = useRef(place.fraction);
  fraction.current = place.fraction;
  useLayoutEffect(() => {
    if (ready && scrolling) stage?.scrollTo(0, fraction.current * laid.height);
  }, [ready, laid, scrolling, stage]);

  useEffect(() => {
    if (!moved.current || !ready || place.fragment) return;
    moved.current = false;
    report({
      section: place.section,
      section_progress: scrolling ? place.fraction : page / count,
      finished: !scrolling && place.section === lastSection && page === count - 1,
    });
  }, [place, ready, page, count, scrolling, lastSection, report]);

  const move = useCallback((to: Place) => {
    moved.current = true;
    setEnded(false);
    setPlace(to);
  }, []);
  const finish = () => {
    report({ section: lastSection, section_progress: 1, finished: true });
    setEnded(true);
  };
  const chapter = (step: 1 | -1, end = false) => {
    const section = place.section + step;
    if (section > lastSection) finish();
    else if (section >= 0) move({ section, fraction: end ? 1 : 0 });
  };
  const turn = (step: 1 | -1) => {
    setShown(false);
    if (ended) {
      if (step < 0) setEnded(false);
      return;
    }
    if (!ready) return;
    const to = page + step;
    if (to >= count) chapter(1);
    else if (to < 0) chapter(-1, true);
    else move({ section: place.section, fraction: to / count });
  };

  const onScroll = () => {
    if (!scrolling || !ready || !stage || ended) return;
    const to = Math.min(1, stage.scrollTop / laid.height);
    if (Math.abs(to - place.fraction) < 0.0005) return;
    const bottom = stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 4;
    if (bottom && place.section === lastSection)
      report({ section: lastSection, section_progress: 1, finished: true });
    else moved.current = true;
    setPlace({ section: place.section, fraction: to });
  };
  const scrollBy = (screens: number) =>
    stage?.scrollBy({ top: screens * stage.clientHeight * 0.85, behavior: "smooth" });

  /** A link of the book under a click. The iframe gets no click: this looks through it. */
  const followLink = (x: number, y: number): boolean => {
    const box = frame.current?.getBoundingClientRect();
    const hit = box && frame.current?.contentDocument?.elementFromPoint(x - box.left, y - box.top);
    const link = hit?.closest("a");
    if (!link) return false;
    const href = link.getAttribute("href") ?? link.getAttribute("xlink:href");
    const target = linkTarget(href, url, documents, window.location.href);
    if (target?.kind === "web") window.open(target.url, "_blank", "noopener,noreferrer");
    if (target?.kind === "place")
      move({ section: target.section, fraction: 0, fragment: target.fragment });
    return target !== null;
  };

  const next = () => (scrolling ? scrollBy(1) : turn(1));
  const previous = () => (scrolling ? scrollBy(-1) : turn(-1));
  const rightToLeft = !!laid?.rightToLeft;
  const progress = bookProgress(
    sizes,
    place.section,
    scrolling ? place.fraction : ready && count > 1 ? page / (count - 1) : place.fraction,
  );
  const chapterAt = chapterOf(toc, place.section);
  const colors = THEMES[prefs.theme];

  return (
    <ReaderFrame
      open={open}
      shown={shown}
      background={colors.background}
      keys={{
        left: rightToLeft ? next : previous,
        right: rightToLeft ? previous : next,
        next,
        previous,
        first: () => move({ section: 0, fraction: 0 }),
        last: () => move({ section: lastSection, fraction: 1 }),
      }}
      contents={
        toc.length > 0
          ? (close) => (
              <nav aria-label={t("reader.contents")}>
                <ul>
                  {toc.map((entry, i) => (
                    <li key={i}>
                      <button
                        type="button"
                        aria-current={i === chapterAt ? "true" : undefined}
                        style={{ paddingLeft: `${0.75 + entry.depth}rem` }}
                        onClick={() => {
                          move({
                            section: entry.section,
                            fraction: 0,
                            fragment: entry.fragment ?? undefined,
                          });
                          close();
                        }}
                        className={cx(
                          "w-full cursor-pointer rounded-lg py-2 pr-3 text-left text-sm transition hover:bg-white/8",
                          i === chapterAt ? "font-semibold text-accent" : "text-muted",
                        )}
                      >
                        {entry.title}
                      </button>
                    </li>
                  ))}
                </ul>
              </nav>
            )
          : undefined
      }
      settings={
        <>
          <fieldset className="border-0 p-0">
            <legend className="mb-2 text-sm font-semibold">{t("reader.textSize")}</legend>
            <div className="flex items-center gap-3">
              <IconButton
                label={t("reader.smaller")}
                disabled={prefs.size <= TEXT_SIZES.min}
                onClick={() => setPrefs({ size: prefs.size - TEXT_SIZES.step })}
              >
                <AArrowDown className="size-5" />
              </IconButton>
              <span className="w-14 text-center text-sm tabular-nums">{prefs.size} %</span>
              <IconButton
                label={t("reader.larger")}
                disabled={prefs.size >= TEXT_SIZES.max}
                onClick={() => setPrefs({ size: prefs.size + TEXT_SIZES.step })}
              >
                <AArrowUp className="size-5" />
              </IconButton>
            </div>
          </fieldset>
          <Choice
            label={t("reader.theme")}
            value={prefs.theme}
            onChange={(theme) => setPrefs({ theme })}
            options={[
              { value: "dark", label: t("reader.themeDark") },
              { value: "sepia", label: t("reader.themeSepia") },
              { value: "light", label: t("reader.themeLight") },
            ]}
          />
          <Choice
            label={t("reader.layout")}
            value={prefs.layout}
            onChange={(layout) => setPrefs({ layout })}
            options={[
              { value: "pages", label: t("reader.layoutPages") },
              { value: "scroll", label: t("reader.layoutScroll") },
            ]}
          />
        </>
      }
      footer={
        <PositionBar
          value={Math.round(progress * SCALE)}
          max={SCALE}
          reversed={rightToLeft}
          text={(n) => `${Math.round((n / SCALE) * 100)} %`}
          onMove={(n) => move(placeAt(sizes, n / SCALE))}
        />
      }
    >
      <div
        ref={setStage}
        onScroll={onScroll}
        className={cx(
          "absolute inset-0 overflow-x-hidden",
          scrolling ? "overflow-y-auto" : "overflow-y-hidden",
        )}
      >
        {text.isError ? (
          <LoadError
            onRetry={() => {
              onReload();
              void text.refetch();
            }}
          />
        ) : ended ? (
          <EndCard open={open} className="min-h-full" />
        ) : (
          <>
            <div
              className="relative w-full"
              style={{ height: scrolling && ready ? laid.height : height }}
            >
              {html !== null ? (
                <iframe
                  key={place.section}
                  ref={frame}
                  title={open.book.title}
                  // No scripts, forms or popups; same origin only so that this page can
                  // lay it out.
                  sandbox="allow-same-origin"
                  srcDoc={html}
                  tabIndex={-1}
                  onLoad={() => setLoads((n) => n + 1)}
                  className={cx("block size-full border-0", ready ? "" : "invisible")}
                />
              ) : null}
              {!ready ? (
                <span
                  className="absolute inset-0 flex items-center justify-center"
                  style={{ color: colors.color }}
                >
                  <Spinner />
                </span>
              ) : null}
              <TapZones
                onLeft={scrolling ? undefined : () => turn(rightToLeft ? 1 : -1)}
                onRight={scrolling ? undefined : () => turn(rightToLeft ? -1 : 1)}
                onMiddle={() => setShown((s) => !s)}
                onPoint={followLink}
                leftIsNext={rightToLeft}
              />
            </div>
            {scrolling && ready ? (
              <div className="flex justify-center gap-3 px-4 pb-24 pt-6">
                {place.section > 0 ? (
                  <Button onClick={() => chapter(-1)}>
                    <ChevronLeft className="size-4" />
                    {t("reader.previousChapter")}
                  </Button>
                ) : null}
                <Button variant="primary" onClick={() => chapter(1)}>
                  {t(place.section < lastSection ? "reader.nextChapter" : "reader.finished")}
                  <ChevronRight className="size-4" />
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </ReaderFrame>
  );
}
