import { type Fit, fitPages, spreadOf, spreads } from "@batvision/core/books";
import {
  AUTO_PAUSE_MS,
  AUTO_SILENT_MS,
  lineAt,
  panelSteps,
  stepOfPage,
  stepSound,
} from "@batvision/core/panels";
import { useQuery } from "@tanstack/react-query";
import { ImageOff, Pause, Play, Volume2, VolumeX } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, buttonClass, IconButton, Spinner } from "../components/ui";
import { api, call, type Schemas } from "../lib/api";
import { errorText } from "../lib/errors";
import { narrationQuery } from "../lib/queries";
import { showToast } from "../lib/toast";
import { Choice, EndCard, PositionBar, ReaderFrame, TapZones, useSize, useStored } from "./frame";
import { PanelPage } from "./PanelPage";
import { useProgress } from "./useProgress";
import { useVoice } from "./useVoice";

type Layout = "auto" | "single" | "double" | "scroll" | "panels";
type Prefs = { layout: Layout; fit: Fit; voice: boolean; advance: boolean };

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
  const [prefs, setPrefs] = useStored<Prefs>("bv.reader.comic", {
    layout: "auto",
    fit: "page",
    voice: true,
    advance: false,
  });
  const narration = useQuery({ ...narrationQuery(book.id), enabled: open.narrated_pages > 0 });
  // Asked for in another book, and this one isn't prepared: whole pages.
  const byPanel = open.narrated_pages > 0 && !narration.isError;
  const layout = prefs.layout === "panels" && !byPanel ? "auto" : prefs.layout;
  const [rightToLeft, setRightToLeft] = useState(open.right_to_left);
  const [page, setPage] = useState(() => Math.min(open.section, pages.length - 1));
  const [ended, setEnded] = useState(false);
  const [shown, setShown] = useState(true);
  const [setStage, screen, stage] = useSize();
  const scrolling = layout === "scroll";
  const guided = layout === "panels";
  const double = layout === "double" || (layout === "auto" && screen.width > screen.height);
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

  // ---- Panel by panel (D134) --------------------------------------------------------------

  const steps = useMemo(
    () => (guided && narration.data ? panelSteps(narration.data.pages, pages.length) : []),
    [guided, narration.data, pages.length],
  );
  /** Panel of the page; past its last one, a page seen another way starts over. */
  const [panel, setPanel] = useState(0);
  const firstStep = stepOfPage(steps, page);
  const stepAt = steps[firstStep + panel]?.page === page ? firstStep + panel : firstStep;
  const step = ended ? undefined : steps[stepAt];
  const goPanel = useCallback(
    (by: 1 | -1) => {
      const to = ended ? steps.length - 1 : stepAt + by;
      const next = steps[to];
      if (to < 0) return;
      if (!next) {
        if (!steps.length) return;
        report({ section: lastPage, finished: true });
        setEnded(true);
        return;
      }
      setEnded(false);
      setPanel(to - stepOfPage(steps, next.page));
      setPage(next.page);
      report({ section: next.page });
    },
    [steps, stepAt, ended, lastPage, report],
  );
  const audioUrl = narration.data?.audio_url ?? "";
  const speaking = guided && prefs.voice && !!step;
  const sound = speaking ? stepSound(audioUrl, step) : null;
  const [saidAll, setSaidAll] = useState<typeof step>(undefined);
  const heard = useVoice(sound, stepSound(audioUrl, steps[stepAt + 1]), () => setSaidAll(step));
  // Back on a panel already heard: it's said again before going on.
  // biome-ignore lint/correctness/useExhaustiveDependencies: on each new panel
  useEffect(() => setSaidAll(undefined), [step]);
  // On to the next panel by itself, once this one has been heard.
  const quiet = speaking && !sound;
  useEffect(() => {
    if (!prefs.advance || !speaking || !(quiet || saidAll === step)) return;
    const timer = setTimeout(() => goPanel(1), quiet ? AUTO_SILENT_MS : AUTO_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [prefs.advance, speaking, quiet, saidAll, step, goPanel]);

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
    setPanel(0);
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

  const move = (by: 1 | -1) => {
    if (scrolling) return scrollBy(by);
    if (!guided) return turn(by);
    setShown(false);
    goPanel(by);
  };
  const next = () => move(1);
  const previous = () => move(-1);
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
            value={layout}
            onChange={(layout) => setPrefs({ layout })}
            options={[
              { value: "auto", label: t("reader.layoutAuto") },
              { value: "single", label: t("reader.layoutSingle") },
              { value: "double", label: t("reader.layoutDouble") },
              { value: "scroll", label: t("reader.layoutScroll") },
              ...(byPanel ? [{ value: "panels" as const, label: t("reader.layoutPanels") }] : []),
            ]}
          />
          {guided ? null : (
            <Choice
              label={t("reader.fit")}
              value={prefs.fit}
              onChange={(fit) => setPrefs({ fit })}
              options={[
                { value: "page", label: t("reader.fitPage") },
                { value: "width", label: t("reader.fitWidth") },
              ]}
            />
          )}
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
          {narration.data?.mp3_url ? (
            <a
              href={`${narration.data.mp3_url}?download=true`}
              download
              className={buttonClass({ size: "sm" })}
            >
              {t("reader.saveMp3")}
            </a>
          ) : null}
        </>
      }
      footer={
        <>
          {guided ? (
            <>
              <IconButton
                label={t("reader.voice")}
                aria-pressed={prefs.voice}
                onClick={() => setPrefs({ voice: !prefs.voice })}
              >
                {prefs.voice ? <Volume2 className="size-5" /> : <VolumeX className="size-5" />}
              </IconButton>
              <IconButton
                label={t("reader.autoAdvance")}
                aria-pressed={prefs.advance && prefs.voice}
                onClick={() =>
                  setPrefs(
                    prefs.advance && prefs.voice
                      ? { advance: false }
                      : { advance: true, voice: true },
                  )
                }
              >
                {prefs.advance && prefs.voice ? (
                  <Pause className="size-5" />
                ) : (
                  <Play className="size-5" />
                )}
              </IconButton>
            </>
          ) : null}
          <PositionBar
            value={page}
            max={lastPage}
            reversed={rightToLeft && !scrolling}
            text={(n) => t("reader.pageOf", { page: n + 1, total: pages.length })}
            onMove={jump}
          />
        </>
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
        ) : guided ? (
          <>
            {step ? (
              <PanelPage
                key={step.page}
                page={pages[step.page] ?? { width: 2, height: 3 }}
                area={
                  step.panel === null
                    ? null
                    : (narration.data?.pages[step.page]?.panels[step.panel] ?? null)
                }
                said={sound ? lineAt(step, heard)?.area : undefined}
                screen={screen}
              >
                <PageImage
                  src={src(step.page)}
                  n={step.page}
                  onReload={onReload}
                  className="size-full"
                />
              </PanelPage>
            ) : (
              <div className="flex h-full items-center justify-center">
                <Spinner className="size-8 text-accent" />
              </div>
            )}
            <TapZones
              onLeft={left}
              onRight={right}
              onMiddle={() => setShown((s) => !s)}
              leftIsNext={rightToLeft}
              byPanel
            />
          </>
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
