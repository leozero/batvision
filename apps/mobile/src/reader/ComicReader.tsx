import { type Fit, fitPages, spreadOf, spreads } from "@batvision/core/books";
import { panelSteps, stepOfPage } from "@batvision/core/panels";
import { useQuery } from "@tanstack/react-query";
import { type RefObject, useCallback, useImperativeHandle, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FlatList,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  View,
} from "react-native";
import { Loading } from "../components/ui";
import { api, call, type Schemas, serverUrl } from "../lib/api";
import { useKeys } from "../lib/input";
import { panelsQuery } from "../lib/queries";
import { IS_TV } from "../lib/tv";
import { Chips, EndCard, PositionBar, ReaderFrame } from "./frame";
import { PageImage } from "./PageImage";
import { Panels } from "./Panels";
import { type Scroller, Spread } from "./Spread";
import type { LocalFiles } from "./source";
import { useProgress } from "./useProgress";
import { useStored } from "./useStored";
import type { Size } from "./zoom";

type Layout = "auto" | "single" | "double" | "scroll" | "panels";
type Prefs = { layout: Layout; fit: Fit };

type Props = {
  open: Schemas["OpenBook"];
  /** The book is on this device (D132). */
  local: LocalFiles | null;
  /** Asks for fresh page addresses: they expire after a day or two. */
  onReload: () => void;
};

/** Where page `n` is, and the name its picture is remembered under. */
function pageOf({ open, local }: Pick<Props, "open" | "local">, n: number) {
  return local
    ? { uri: `${local.folder}${local.files[n]?.name}`, cacheKey: `${local.contentId}/${n}` }
    : { uri: serverUrl(`${open.pages_url}/${n}`) };
}

/** Comics and manga: images, one or two to a screen, or one under the other (webtoons). */
export function ComicReader({ open, local, onReload }: Props) {
  const { t } = useTranslation();
  const { pages, book } = open;
  const { report, failed } = useProgress(book.id, local !== null);
  const [prefs, setPrefs] = useStored<Prefs>("bv.reader.comic", {
    // From the couch, a whole page is too small to read (D137).
    layout: IS_TV ? "panels" : "auto",
    fit: "page",
  });
  const [rightToLeft, setRightToLeft] = useState(open.right_to_left);
  const [directionFailed, setDirectionFailed] = useState(false);
  const [page, setPage] = useState(() => Math.min(open.section, pages.length - 1));
  const [ended, setEnded] = useState(false);
  const byKeys = useKeys();
  // With a remote, the first key turns the page: the bars wait for OK.
  const [shown, setShown] = useState(!byKeys);
  const [screen, setScreen] = useState<Size | null>(null);
  /** Where to jump to, once: each value is a new request. */
  const [jump, setJump] = useState<{ page: number } | null>(null);
  /** One retry asks again for every page that failed. */
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    setAttempt((n) => n + 1);
    onReload();
  }, [onReload]);
  const lastPage = pages.length - 1;
  // A book kept on this device doesn't know whether it was prepared since: the server does,
  // when it can be reached.
  const panels = useQuery({
    ...panelsQuery(book.id),
    enabled: local !== null || open.panel_pages > 0,
    retry: local === null,
  });
  const byPanel = local ? panels.isSuccess : open.panel_pages > 0 && !panels.isError;
  // Asked for in another book, and this one isn't prepared: whole pages.
  const layout = prefs?.layout === "panels" && !byPanel ? "auto" : prefs?.layout;
  const scrolling = layout === "scroll";
  const guided = layout === "panels";
  const steps = useMemo(
    () => (guided && panels.data ? panelSteps(panels.data.pages, pages.length) : []),
    [guided, panels.data, pages.length],
  );
  /** Panel of the page. */
  const [panel, setPanel] = useState(0);
  const firstStep = stepOfPage(steps, page);
  const stepAt = steps[firstStep + panel]?.page === page ? firstStep + panel : firstStep;
  const step = steps[stepAt];

  /** The reader moved: to pages, or past the last one. */
  const onPlace = useCallback(
    (to: number[] | null) => {
      setEnded(to === null);
      if (to === null) return report({ section: lastPage, finished: true });
      setPage(to[0] ?? 0);
      const section = to.at(-1) ?? 0;
      report({ section, finished: section === lastPage });
    },
    [lastPage, report],
  );

  const goPanel = useCallback(
    (by: 1 | -1) => {
      setShown(false);
      const to = stepAt + by;
      if (to < 0) return;
      const next = steps[to];
      if (!next) return onPlace(null);
      setPanel(to - stepOfPage(steps, next.page));
      // On the same page, there's nothing new to save.
      if (next.page !== page) onPlace([next.page]);
    },
    [steps, stepAt, page, onPlace],
  );

  const setDirection = (rtl: boolean) => {
    setRightToLeft(rtl);
    call(
      api().PUT("/api/books/{id}/direction", {
        params: { path: { id: book.id } },
        body: { right_to_left: rtl },
      }),
    )
      .then(() => setDirectionFailed(false))
      .catch(() => setDirectionFailed(true));
  };

  /** The pages on screen, for the remote. */
  const control = useRef<Control>(null);
  const move = (by: 1 | -1) => (guided ? goPanel(by) : control.current?.turn(by));
  const hide = useCallback(() => setShown(false), []);
  const toggle = useCallback(() => setShown((s) => !s), []);
  const common = {
    open,
    local,
    page,
    ended,
    onPlace,
    attempt,
    onReload: retry,
    jump,
    onToggle: toggle,
    onTurn: hide,
    control,
  };
  return (
    <ReaderFrame
      open={open}
      shown={shown}
      ended={ended}
      onShow={setShown}
      keys={{
        left: () => move(rightToLeft ? 1 : -1),
        right: () => move(rightToLeft ? -1 : 1),
        next: () => move(1),
        previous: () => move(-1),
        scroll: (by) => !guided && !!control.current?.scroll(by),
      }}
      notSaved={failed}
      settings={
        prefs && layout ? (
          <>
            <Chips
              tvFocus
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
              <Chips
                label={t("reader.fit")}
                value={prefs.fit}
                onChange={(fit) => setPrefs({ fit })}
                options={[
                  { value: "page", label: t("reader.fitPage") },
                  { value: "width", label: t("reader.fitWidth") },
                ]}
              />
            )}
            <Chips
              label={t("reader.direction")}
              hint={
                directionFailed
                  ? t("errors.network")
                  : book.series_id
                    ? t("reader.directionHint")
                    : undefined
              }
              value={rightToLeft ? "rtl" : "ltr"}
              onChange={(d) => setDirection(d === "rtl")}
              options={[
                { value: "ltr", label: t("reader.leftToRight") },
                { value: "rtl", label: t("reader.rightToLeft") },
              ]}
            />
          </>
        ) : null
      }
      footer={
        <PositionBar
          value={page}
          max={lastPage}
          reversed={rightToLeft && !scrolling}
          text={(n) => t("reader.pageOf", { page: n + 1, total: pages.length })}
          onMove={(to) => {
            setPanel(0);
            setJump({ page: to });
            onPlace([to]);
          }}
        />
      }
    >
      <View
        className="flex-1"
        onLayout={(e) => {
          const { width, height } = e.nativeEvent.layout;
          if (width && height) setScreen({ width, height });
        }}
      >
        {!prefs || !screen ? null : guided ? (
          ended ? (
            <EndCard open={open} />
          ) : step ? (
            <Panels
              step={step}
              page={pages[page] ?? screen}
              total={pages.length}
              screen={screen}
              rightToLeft={rightToLeft}
              onMove={goPanel}
              onToggle={toggle}
              onReload={retry}
            >
              {(size) => (
                <PageImage
                  {...pageOf({ open, local }, page)}
                  size={size}
                  page={pages[page]}
                  sharp
                  attempt={attempt}
                  onReload={retry}
                />
              )}
            </Panels>
          ) : (
            <Loading />
          )
        ) : scrolling ? (
          // Laid out anew, on the same page, when the screen turns.
          <Column
            key={`${screen.width}-${prefs.fit}`}
            {...common}
            screen={screen}
            fit={prefs.fit}
          />
        ) : (
          <Pages
            {...common}
            screen={screen}
            fit={prefs.fit}
            double={layout === "double" || (layout === "auto" && screen.width > screen.height)}
            rightToLeft={rightToLeft}
          />
        )}
      </View>
    </ReaderFrame>
  );
}

/** What the remote asks of the pages (D137). */
type Control = {
  turn: (by: 1 | -1) => void;
  /** False when there's nothing to scroll: the page is whole on screen, or at its top. */
  scroll: (by: 1 | -1) => boolean;
};

type ViewProps = Props & {
  control: RefObject<Control | null>;
  attempt: number;
  screen: Size;
  fit: Fit;
  page: number;
  ended: boolean;
  jump: { page: number } | null;
  onPlace: (pages: number[] | null) => void;
  onToggle: () => void;
  /** The reader goes on: the bars leave. */
  onTurn: () => void;
};

/** One spread to a screen, swiped or tapped from one to the next. */
function Pages(props: ViewProps & { double: boolean; rightToLeft: boolean }) {
  const { open, screen, double, rightToLeft } = props;
  const groups = useMemo(() => spreads(open.pages, double), [open.pages, double]);
  return (
    // A list keeps its place by distance: a new one, at the same page, when that changes.
    <PageList
      key={`${screen.width}x${screen.height}-${double}-${rightToLeft}`}
      {...props}
      groups={groups}
    />
  );
}

function PageList({
  open,
  local,
  screen,
  fit,
  page,
  ended,
  jump,
  rightToLeft,
  groups,
  onPlace,
  onToggle,
  onTurn,
  control,
  attempt,
  onReload,
}: ViewProps & { rightToLeft: boolean; groups: number[][] }) {
  const { t } = useTranslation();
  const list = useRef<FlatList<number[] | null>>(null);
  const [zoomed, setZoomed] = useState(false);
  const count = groups.length + 1;
  // Right to left: the same list, back to front, its end on the left.
  const data = useMemo(() => {
    const all: (number[] | null)[] = [...groups, null];
    return rightToLeft ? all.reverse() : all;
  }, [groups, rightToLeft]);
  const place = useCallback(
    (index: number) => (rightToLeft ? count - 1 - index : index),
    [rightToLeft, count],
  );
  const at = ended ? groups.length : spreadOf(groups, page);
  const first = useRef(place(at)).current;
  /** A finger moves the list: what it shows is where the reader is. */
  const dragging = useRef(false);

  const show = (to: number, animated: boolean) => {
    dragging.current = false;
    list.current?.scrollToIndex({ index: place(to), animated });
  };
  const seen = useRef(jump);
  if (seen.current !== jump) {
    seen.current = jump;
    // After this render: the list may not know its new place yet.
    if (jump) queueMicrotask(() => show(spreadOf(groups, jump.page), false));
  }

  const turn = (step: 1 | -1) => {
    onTurn();
    const to = at + step;
    if (to < 0 || to >= count) return;
    show(to, true);
    onPlace(groups[to] ?? null);
  };
  const scroller = useRef<Scroller>(null);
  useImperativeHandle(control, () => ({
    turn,
    scroll: (by) => {
      if (fit !== "width") return false;
      if (scroller.current?.scroll(by)) return true;
      // Past the bottom of a page, the next one.
      if (by === 1) turn(1);
      return by === 1;
    },
  }));
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement } = e.nativeEvent;
    // The screen is turning: these are another list's distances.
    if (!dragging.current || Math.abs(layoutMeasurement.width - screen.width) > 1) return;
    const to = place(Math.min(count - 1, Math.max(0, Math.round(contentOffset.x / screen.width))));
    if (to === at) return;
    onTurn();
    onPlace(groups[to] ?? null);
  };

  return (
    <FlatList
      ref={list}
      testID="pages"
      data={data}
      extraData={[at, fit, attempt]}
      keyExtractor={(pages) => (pages ? `p${pages[0]}` : "end")}
      horizontal
      pagingEnabled
      bounces={false}
      overScrollMode="never"
      scrollEnabled={!zoomed}
      showsHorizontalScrollIndicator={false}
      initialScrollIndex={first}
      getItemLayout={(_, index) => ({
        length: screen.width,
        offset: screen.width * index,
        index,
      })}
      // The spread on screen and two on each side: ready before they're turned to.
      windowSize={5}
      initialNumToRender={1}
      maxToRenderPerBatch={2}
      scrollEventThrottle={16}
      onScrollBeginDrag={() => {
        dragging.current = true;
      }}
      onScroll={onScroll}
      renderItem={({ item: group, index }) => {
        if (!group)
          return (
            <View style={screen}>
              <EndCard open={open} />
            </View>
          );
        const sizes = fitPages(
          group.flatMap((n) => open.pages[n] ?? []),
          screen,
          fit,
        );
        const shown = group.map((n, i) => ({ n, size: sizes[i] ?? screen }));
        if (rightToLeft) shown.reverse();
        const active = place(index) === at;
        const label = t("reader.pageOf", {
          page: group.map((n) => n + 1).join("-"),
          total: open.pages.length,
        });
        return (
          <View
            accessible
            accessibilityRole="image"
            accessibilityLabel={label}
            testID={active ? "page" : undefined}
            accessibilityActions={[
              { name: "activate", label: t("reader.toggleControls") },
              { name: "next", label: t("reader.nextPage") },
              { name: "previous", label: t("reader.previousPage") },
              // The button of a page that failed is inside this one element.
              { name: "retry", label: t("common.retry") },
            ]}
            onAccessibilityAction={(e) => {
              const { actionName } = e.nativeEvent;
              if (actionName === "activate") onToggle();
              else if (actionName === "retry") onReload();
              else turn(actionName === "next" ? 1 : -1);
            }}
          >
            <Spread
              screen={screen}
              content={{
                width: sizes.reduce((sum, s) => sum + s.width, 0),
                height: sizes[0]?.height ?? screen.height,
              }}
              active={active}
              onSide={(side) => turn((side === "left") === rightToLeft ? 1 : -1)}
              onMiddle={onToggle}
              onZoom={setZoomed}
              scroller={active ? scroller : undefined}
            >
              {(sharp) =>
                shown.map(({ n, size }) => (
                  <PageImage
                    key={n}
                    {...pageOf({ open, local }, n)}
                    size={size}
                    page={open.pages[n]}
                    sharp={sharp}
                    attempt={attempt}
                    onReload={onReload}
                  />
                ))
              }
            </Spread>
          </View>
        );
      }}
    />
  );
}

/** The widest a page gets in a column, unless asked to fill the screen. */
const COLUMN = 900;

/** All the pages one under the other. */
function Column({
  open,
  local,
  screen,
  fit,
  page,
  jump,
  onPlace,
  onToggle,
  onTurn,
  control,
  attempt,
  onReload,
}: ViewProps) {
  const { t } = useTranslation();
  const { pages } = open;
  const list = useRef<FlatList<Schemas["PageSize"]>>(null);
  const width = fit === "width" ? screen.width : Math.min(screen.width, COLUMN);
  const { sizes, tops, total } = useMemo(() => {
    let total = 0;
    const tops: number[] = [];
    const sizes = pages.map((p) => {
      const size = fitPages([p], { width, height: 0 }, "width")[0] ?? { width, height: width };
      tops.push(total);
      total += size.height;
      return size;
    });
    return { sizes, tops, total };
  }, [pages, width]);
  const first = useRef(page).current;
  /** Where the column is, or is going. */
  const offset = useRef(tops[first] ?? 0);
  const dragging = useRef(false);
  const seen = useRef(jump);
  if (seen.current !== jump) {
    seen.current = jump;
    dragging.current = false;
    if (jump) {
      const to = tops[jump.page] ?? 0;
      offset.current = to;
      queueMicrotask(() => list.current?.scrollToOffset({ offset: to, animated: false }));
    }
  }
  const finished = useRef(false);
  useImperativeHandle(control, () => {
    const scroll = (by: 1 | -1) => {
      if (by < 0 && offset.current <= 0) return false;
      // As a finger would: what it shows is where the reader is.
      dragging.current = true;
      onTurn();
      const to = offset.current + by * screen.height * 0.85;
      offset.current = Math.min(total, Math.max(0, to));
      list.current?.scrollToOffset({ offset: offset.current, animated: true });
      return true;
    };
    return { turn: scroll, scroll };
  });
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement } = e.nativeEvent;
    if (!dragging.current || Math.abs(layoutMeasurement.width - screen.width) > 1) return;
    const bottom = contentOffset.y + layoutMeasurement.height;
    // Well into the end card.
    const over = bottom > total + screen.height * 0.4;
    if (over !== finished.current) {
      finished.current = over;
      if (over) return onPlace(null);
    }
    if (over) return;
    const past = tops.findIndex((top) => top > contentOffset.y + 2);
    const now = bottom >= total || past < 0 ? pages.length - 1 : Math.max(0, past - 1);
    if (now !== page) onPlace([now]);
  };
  return (
    <FlatList
      ref={list}
      testID="pages"
      data={pages}
      extraData={attempt}
      keyExtractor={(_, n) => String(n)}
      showsVerticalScrollIndicator={false}
      initialScrollIndex={first}
      getItemLayout={(_, index) => ({
        length: sizes[index]?.height ?? 0,
        offset: tops[index] ?? 0,
        index,
      })}
      windowSize={5}
      initialNumToRender={2}
      scrollEventThrottle={32}
      onScrollBeginDrag={() => {
        dragging.current = true;
        onTurn();
      }}
      onScroll={onScroll}
      onScrollEndDrag={(e) => {
        offset.current = e.nativeEvent.contentOffset.y;
      }}
      onMomentumScrollEnd={(e) => {
        offset.current = e.nativeEvent.contentOffset.y;
      }}
      ListFooterComponent={
        <View style={{ height: screen.height }}>
          <EndCard open={open} />
        </View>
      }
      renderItem={({ item, index }) => (
        <Pressable
          accessibilityRole="image"
          accessibilityLabel={t("reader.pageOf", { page: index + 1, total: pages.length })}
          accessibilityActions={[
            { name: "activate", label: t("reader.toggleControls") },
            { name: "retry", label: t("common.retry") },
          ]}
          onAccessibilityAction={(e) =>
            e.nativeEvent.actionName === "retry" ? onReload() : onToggle()
          }
          onPress={onToggle}
          style={{ alignItems: "center" }}
        >
          <PageImage
            {...pageOf({ open, local }, index)}
            size={sizes[index] ?? screen}
            page={item}
            attempt={attempt}
            onReload={onReload}
          />
        </Pressable>
      )}
    />
  );
}
