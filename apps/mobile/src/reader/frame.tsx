import { fullTitle } from "@batvision/core/books";
import { useKeepAwake } from "expo-keep-awake";
import * as NavigationBar from "expo-navigation-bar";
import { router, Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { ArrowLeft, List, SlidersHorizontal } from "lucide-react-native";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  BackHandler,
  Platform,
  StyleSheet,
  Text,
  TVFocusGuideView,
  type TVRemoteEvent,
  useTVEventHandler,
  View,
} from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Pressable } from "../components/Pressable";
import { Sheet } from "../components/Sheet";
import { KeyHint } from "../components/tv/KeyHint";
import { Button, COLORS } from "../components/ui";
import type { Schemas } from "../lib/api";
import { bookPage } from "../lib/books";
import { useKeys } from "../lib/input";
import { REPEAT_WINDOW_MS } from "../lib/remote";
import { ui } from "../lib/scale";
import { useSyncState } from "../lib/sync";
import { IS_TV, TV_SIZE } from "../lib/tv";
import { barStep, readerKey } from "./keys";

type Left = Pick<Schemas["BookSummary"], "id" | "series_id">;

/** The page that shows the book: back to it when the reader came from there. */
function toBook(book: Left) {
  router.dismissTo(bookPage(book));
}

export function leave(book: Left) {
  if (router.canGoBack()) router.back();
  else toBook(book);
}

/** What the keys of a remote or a gamepad do in a book, its bars hidden (D137). */
export type ReaderKeys = {
  left: () => void;
  right: () => void;
  next: () => void;
  previous: () => void;
  /** Down (1) or up the page; false when there's nothing to scroll: the bars come instead. */
  scroll: (by: 1 | -1) => boolean;
};

/** How long the keys are told when a book opens. */
const HINT_MS = 5_000;

/** `run` on each press of a remote's key: Android TV hands React Native its release (1). */
function useRemote(run: (key: string) => void) {
  const latest = useRef(run);
  latest.current = run;
  useTVEventHandler(
    useCallback((evt: TVRemoteEvent) => {
      if (evt.eventType === "focus" || evt.eventType === "blur") return;
      if (Number(evt.eventKeyAction) === 1) latest.current(evt.eventType);
    }, []),
  );
}

/**
 * The screen of a book: its pages, and bars over them that a tap or OK shows or hides. The
 * end of the book always has them.
 */
export function ReaderFrame({
  open,
  shown: asked,
  ended,
  onShow,
  keys,
  background = "#000",
  notSaved,
  contents,
  settings,
  footer,
  children,
}: {
  open: Schemas["OpenBook"];
  /** The bars are visible. */
  shown: boolean;
  ended: boolean;
  onShow: (shown: boolean) => void;
  keys: ReaderKeys;
  background?: string;
  notSaved: boolean;
  contents?: (close: () => void) => ReactNode;
  settings: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const [panel, setPanel] = useState<"settings" | "contents" | null>(null);
  const shown = asked || ended;
  useKeepAwake();

  const byKeys = useKeys();
  useRemote((pressed) => {
    // The sheet has its own buttons.
    const key = panel ? null : readerKey(pressed, shown);
    if (!key) return;
    setHint(false);
    if (key === "show") onShow(true);
    else if (key === "up" || key === "down") {
      if (!keys.scroll(key === "down" ? 1 : -1)) onShow(true);
    } else keys[key]();
  });
  const [hint, setHint] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setHint(false), HINT_MS);
    return () => clearTimeout(timer);
  }, []);
  // Back, with keys: hides the bars, then leaves.
  useEffect(() => {
    if (!byKeys || !asked || ended) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      onShow(false);
      return true;
    });
    return () => sub.remove();
  }, [byKeys, asked, ended, onShow]);

  useEffect(() => {
    if (Platform.OS !== "android") return;
    void NavigationBar.setVisibilityAsync("hidden").catch(() => {});
    return () => {
      void NavigationBar.setVisibilityAsync("visible").catch(() => {});
    };
  }, []);
  // A TV may cut the screen's edges (overscan).
  const edge = IS_TV ? 40 : 8;
  const sides = { paddingLeft: insets.left + edge, paddingRight: insets.right + edge };
  const ends = IS_TV ? 16 : 0;
  return (
    <View testID="reader" className="flex-1" style={{ backgroundColor: background }}>
      {/* iOS asks the screen, Android the component. */}
      <Stack.Screen options={{ statusBarHidden: true, autoHideHomeIndicator: true }} />
      <StatusBar hidden />
      {children}
      {byKeys && !shown ? (
        // Holds the remote while the bars are away: nothing under it gets the keys.
        <TVFocusGuideView
          trapFocusUp
          trapFocusDown
          trapFocusLeft
          trapFocusRight
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
        >
          <Pressable
            testID="reader-keys"
            accessibilityLabel={t("reader.toggleControls")}
            hasTVPreferredFocus
            noRing
            style={{ flex: 1 }}
          />
        </TVFocusGuideView>
      ) : null}
      {byKeys && hint && !shown ? (
        <Animated.View
          exiting={FadeOut.duration(300)}
          pointerEvents="none"
          style={{
            position: "absolute",
            bottom: TV_SIZE.edgeY,
            alignSelf: "center",
            flexDirection: "row",
            gap: 20,
            paddingHorizontal: 20,
            paddingVertical: 10,
            borderRadius: 20,
            backgroundColor: "#000000e0",
          }}
        >
          <KeyHint keyLabel="◀ ▶" label={t("tv.hintTurn")} />
          <KeyHint keyLabel="OK" label={t("reader.settings")} />
        </Animated.View>
      ) : null}
      {shown ? (
        <Animated.View
          entering={FadeIn.duration(150)}
          exiting={FadeOut.duration(150)}
          style={[
            { position: "absolute", left: 0, right: 0, top: 0, backgroundColor: "#000000f5" },
            sides,
            { paddingTop: insets.top + ends },
          ]}
        >
          <View className="h-14 flex-row items-center gap-1">
            {/* A remote has its own Back. */}
            {IS_TV ? null : (
              <BarButton testID="back" label={t("common.back")} onPress={() => leave(open.book)}>
                <ArrowLeft color={COLORS.fg} size={ui(22)} />
              </BarButton>
            )}
            <Text numberOfLines={1} className="flex-1 text-base font-semibold text-fg">
              {fullTitle(t, open.book)}
            </Text>
            {contents ? (
              <BarButton
                testID="contents"
                label={t("reader.contents")}
                onPress={() => setPanel("contents")}
              >
                <List color={COLORS.fg} size={ui(22)} />
              </BarButton>
            ) : null}
            <BarButton
              testID="reader-settings"
              tvFocus={byKeys && !ended}
              label={t("reader.settings")}
              onPress={() => setPanel("settings")}
            >
              <SlidersHorizontal color={COLORS.fg} size={ui(20)} />
            </BarButton>
          </View>
          {notSaved ? (
            <Text accessibilityLiveRegion="polite" className="px-2 pb-3 text-sm text-danger">
              {t("reader.notSaved")}
            </Text>
          ) : null}
        </Animated.View>
      ) : null}
      {shown ? (
        <Animated.View
          entering={FadeIn.duration(150)}
          exiting={FadeOut.duration(150)}
          style={[
            { position: "absolute", left: 0, right: 0, bottom: 0, backgroundColor: "#000000f5" },
            sides,
            { paddingBottom: insets.bottom + ends },
          ]}
        >
          {footer}
        </Animated.View>
      ) : null}
      <Sheet
        open={panel === "settings"}
        onClose={() => setPanel(null)}
        title={t("reader.settings")}
        testID="reader-settings-sheet"
      >
        <View className="gap-5">{settings}</View>
      </Sheet>
      {contents ? (
        <Sheet
          open={panel === "contents"}
          onClose={() => setPanel(null)}
          title={t("reader.contents")}
          testID="contents-sheet"
        >
          {contents(() => setPanel(null))}
        </Sheet>
      ) : null}
    </View>
  );
}

export function BarButton({
  label,
  onPress,
  disabled,
  tvFocus,
  testID,
  children,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  /** The remote starts on this button. */
  tvFocus?: boolean;
  testID?: string;
  children: ReactNode;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      hasTVPreferredFocus={tvFocus}
      disabled={disabled}
      onPress={onPress}
      className={`size-11 items-center justify-center rounded-full active:opacity-60 ${disabled ? "opacity-30" : ""}`}
    >
      {children}
    </Pressable>
  );
}

/** A setting with a few short choices, all in view. */
export function Chips<T extends string>({
  label,
  hint,
  value,
  options,
  onChange,
  tvFocus,
}: {
  label: string;
  hint?: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
  /** The remote starts on the current choice. */
  tvFocus?: boolean;
}) {
  return (
    <View className="gap-2">
      <Text className="text-sm font-semibold text-fg">{label}</Text>
      {/* At the end of a row, the remote stays in it: only up and down change rows. */}
      <TVFocusGuideView
        trapFocusLeft
        trapFocusRight
        accessibilityRole="radiogroup"
        style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}
      >
        {options.map((o) => {
          const selected = o.value === value;
          return (
            <Pressable
              key={o.value}
              testID={`choice-${o.value}`}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected }}
              hasTVPreferredFocus={tvFocus && selected}
              onPress={() => onChange(o.value)}
              className={`rounded-full px-4 py-2.5 active:opacity-70 ${selected ? "bg-accent" : "bg-surface-2"}`}
            >
              <Text
                className={`text-sm font-semibold ${selected ? "text-accent-ink" : "text-muted"}`}
              >
                {o.label}
              </Text>
            </Pressable>
          );
        })}
      </TVFocusGuideView>
      {hint ? <Text className="text-xs text-faint">{hint}</Text> : null}
    </View>
  );
}

/** The position in the book. Dragged, it moves once released: pages don't all load. */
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
  const bar = useRef({ left: 0, width: 1 });
  const at = draft ?? value;
  const byKeys = useKeys();
  const valueAt = (x: number) => {
    const share = Math.min(1, Math.max(0, x / bar.current.width));
    return Math.round((reversed ? 1 - share : share) * max);
  };
  return (
    <View className="h-14 flex-row items-center gap-5 px-4">
      {byKeys ? (
        <KeyBar
          value={at}
          max={max}
          reversed={reversed}
          onDraft={setDraft}
          onMove={(to) => {
            setDraft(null);
            onMove(to);
          }}
        />
      ) : (
        <View
          testID="position"
          accessible
          accessibilityRole="adjustable"
          accessibilityLabel={t("reader.position")}
          accessibilityValue={{ text: text(at) }}
          accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
          onAccessibilityAction={(e) => {
            const step = Math.max(1, Math.round(max / 50));
            const to = value + (e.nativeEvent.actionName === "increment" ? step : -step);
            onMove(Math.min(max, Math.max(0, to)));
          }}
          hitSlop={8}
          className="h-11 flex-1 justify-center"
          onLayout={(e) => {
            bar.current.width = e.nativeEvent.layout.width || 1;
          }}
          onStartShouldSetResponder={() => true}
          onResponderTerminationRequest={() => false}
          onResponderGrant={(e) => {
            const { locationX, pageX } = e.nativeEvent;
            bar.current.left = pageX - locationX;
            setDraft(valueAt(locationX));
          }}
          onResponderMove={(e) => setDraft(valueAt(e.nativeEvent.pageX - bar.current.left))}
          onResponderRelease={(e) => {
            setDraft(null);
            onMove(valueAt(e.nativeEvent.pageX - bar.current.left));
          }}
          onResponderTerminate={() => setDraft(null)}
        >
          <Track at={at} max={max} reversed={reversed} />
        </View>
      )}
      <Text className="text-xs text-fg" style={{ fontVariant: ["tabular-nums"] }}>
        {text(at)}
      </Text>
    </View>
  );
}

/** The bar itself, filled up to where the reader is. */
function Track({
  at,
  max,
  reversed,
  focused,
}: {
  at: number;
  max: number;
  reversed?: boolean;
  focused?: boolean;
}) {
  const filled = `${max > 0 ? (at / max) * 100 : 100}%` as const;
  return (
    // Not to be touched itself: `locationX` is the whole bar's.
    <View pointerEvents="none" className="h-1 rounded-full bg-white/25">
      <View
        className="absolute h-1 rounded-full bg-accent"
        style={reversed ? { right: 0, width: filled } : { left: 0, width: filled }}
      />
      <View
        className="absolute size-4 rounded-full bg-accent"
        style={[
          { top: -6 },
          reversed ? { right: filled, marginRight: -8 } : { left: filled, marginLeft: -8 },
          focused ? { boxShadow: "0 0 0 5px rgba(244,183,64,0.35)" } : null,
        ]}
      />
    </View>
  );
}

/** Once the keys stop, the book goes where the bar was moved. */
const SETTLE_MS = 700;

/** The bar under a remote (D137): left and right move it, OK goes there at once. */
function KeyBar({
  value,
  max,
  reversed,
  onDraft,
  onMove,
}: {
  value: number;
  max: number;
  reversed?: boolean;
  onDraft: (value: number) => void;
  onMove: (value: number) => void;
}) {
  const { t } = useTranslation();
  const [focused, setFocused] = useState(false);
  const presses = useRef({ at: 0, repeats: 0 });
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  useRemote((key) => {
    if (!focused || (key !== "left" && key !== "right")) return;
    const now = Date.now();
    const { at, repeats } = presses.current;
    presses.current = { at: now, repeats: now - at < REPEAT_WINDOW_MS ? repeats + 1 : 0 };
    const by = (key === "right") === !reversed ? 1 : -1;
    const to = value + by * barStep(max, presses.current.repeats);
    const kept = Math.min(max, Math.max(0, to));
    onDraft(kept);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => onMove(kept), SETTLE_MS);
  });
  return (
    <TVFocusGuideView trapFocusLeft trapFocusRight style={{ flex: 1 }}>
      <Pressable
        testID="position"
        accessibilityRole="adjustable"
        accessibilityLabel={t("reader.position")}
        noRing
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onPress={() => {
          clearTimeout(timer.current);
          onMove(value);
        }}
        className="h-11 justify-center"
      >
        <Track at={value} max={max} reversed={reversed} focused={focused} />
      </Pressable>
    </TVFocusGuideView>
  );
}

/** After the last page: the next volume, or back to the book. */
export function EndCard({ open }: { open: Schemas["OpenBook"] }) {
  const { t } = useTranslation();
  // Without the server, only a volume kept on this device opens (D132).
  const { online, items } = useSyncState();
  const kept = items.some((i) => i.kind === "book" && i.id === open.next_id && i.status === "done");
  const next_id = online || kept ? open.next_id : null;
  return (
    <View testID="book-end" className="flex-1 items-center justify-center gap-6 bg-bg p-8">
      <Text className="text-2xl font-bold text-fg">{t("reader.finished")}</Text>
      <View className="w-full max-w-xs gap-3">
        {next_id ? (
          <Button
            testID="next-volume"
            variant="primary"
            tvFocus
            onPress={() => router.replace(`/read/${next_id}`)}
          >
            {t("reader.nextVolume")}
          </Button>
        ) : null}
        <Button
          testID="leave-book"
          tvFocus={!next_id}
          onPress={() => (online ? toBook(open.book) : leave(open.book))}
        >
          {t(online ? "reader.backToBook" : "common.back")}
        </Button>
      </View>
    </View>
  );
}
