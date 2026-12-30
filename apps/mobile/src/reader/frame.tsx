import { fullTitle } from "@batvision/core/books";
import { useKeepAwake } from "expo-keep-awake";
import * as NavigationBar from "expo-navigation-bar";
import { router, Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { ArrowLeft, List, SlidersHorizontal } from "lucide-react-native";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Platform, Text, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Pressable } from "../components/Pressable";
import { Sheet } from "../components/Sheet";
import { Button, COLORS } from "../components/ui";
import type { Schemas } from "../lib/api";
import { ui } from "../lib/scale";
import { useSyncState } from "../lib/sync";

type Left = Pick<Schemas["BookSummary"], "id" | "series_id">;

/** The page that shows the book: back to it when the reader came from there. */
function toBook(book: Left) {
  router.dismissTo(book.series_id ? `/book-series/${book.series_id}` : `/book/${book.id}`);
}

export function leave(book: Left) {
  if (router.canGoBack()) router.back();
  else toBook(book);
}

/** The screen of a book: its pages, and bars over them that a tap shows or hides. */
export function ReaderFrame({
  open,
  shown,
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
  useKeepAwake();
  useEffect(() => {
    if (Platform.OS !== "android") return;
    void NavigationBar.setVisibilityAsync("hidden").catch(() => {});
    return () => {
      void NavigationBar.setVisibilityAsync("visible").catch(() => {});
    };
  }, []);
  const sides = { paddingLeft: insets.left + 8, paddingRight: insets.right + 8 };
  return (
    <View testID="reader" className="flex-1" style={{ backgroundColor: background }}>
      {/* iOS asks the screen, Android the component. */}
      <Stack.Screen options={{ statusBarHidden: true, autoHideHomeIndicator: true }} />
      <StatusBar hidden />
      {children}
      {shown ? (
        <Animated.View
          entering={FadeIn.duration(150)}
          exiting={FadeOut.duration(150)}
          style={[
            { position: "absolute", left: 0, right: 0, top: 0, backgroundColor: "#000000f5" },
            sides,
            { paddingTop: insets.top },
          ]}
        >
          <View className="h-14 flex-row items-center gap-1">
            <BarButton testID="back" label={t("common.back")} onPress={() => leave(open.book)}>
              <ArrowLeft color={COLORS.fg} size={ui(22)} />
            </BarButton>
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
            { paddingBottom: insets.bottom },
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
  selected,
  testID,
  children,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  /** On or off, for a button that switches something. */
  selected?: boolean;
  testID?: string;
  children: ReactNode;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled, selected }}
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
}: {
  label: string;
  hint?: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <View className="gap-2">
      <Text className="text-sm font-semibold text-fg">{label}</Text>
      <View accessibilityRole="radiogroup" className="flex-row flex-wrap gap-2">
        {options.map((o) => {
          const selected = o.value === value;
          return (
            <Pressable
              key={o.value}
              testID={`choice-${o.value}`}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected }}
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
      </View>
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
  const filled = `${max > 0 ? (at / max) * 100 : 100}%` as const;
  const valueAt = (x: number) => {
    const share = Math.min(1, Math.max(0, x / bar.current.width));
    return Math.round((reversed ? 1 - share : share) * max);
  };
  return (
    <View className="h-14 flex-row items-center gap-5 px-4">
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
        {/* Not to be touched themselves: `locationX` is the bar's. */}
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
            ]}
          />
        </View>
      </View>
      <Text className="text-xs text-fg" style={{ fontVariant: ["tabular-nums"] }}>
        {text(at)}
      </Text>
    </View>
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
            onPress={() => router.replace(`/read/${next_id}`)}
          >
            {t("reader.nextVolume")}
          </Button>
        ) : null}
        <Button testID="leave-book" onPress={() => (online ? toBook(open.book) : leave(open.book))}>
          {t(online ? "reader.backToBook" : "common.back")}
        </Button>
      </View>
    </View>
  );
}
