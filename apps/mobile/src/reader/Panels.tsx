import {
  AUTO_PAUSE_MS,
  AUTO_SILENT_MS,
  focusPage,
  lineAt,
  type Step,
  stepSound,
} from "@batvision/core/panels";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { type DimensionValue, View } from "react-native";
import {
  GestureDetector,
  usePanGesture,
  useSimultaneousGestures,
  useTapGesture,
} from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import Video from "react-native-video";
import { COLORS } from "../components/ui";
import { type Schemas, serverUrl } from "../lib/api";
import type { Size } from "./zoom";

/** A finger that goes further than this, sideways, swiped. */
const SWIPE = 45;

/** A comic panel by panel, and aloud (D134): one stop, and what goes to the others. */
export function Panels({
  narration,
  steps,
  at,
  page,
  total,
  screen,
  rightToLeft,
  voice,
  advance,
  onMove,
  onToggle,
  onReload,
  children,
}: {
  narration: Schemas["BookNarration"];
  steps: readonly Step[];
  at: number;
  page: Size;
  /** Pages of the book. */
  total: number;
  screen: Size;
  rightToLeft: boolean;
  voice: boolean;
  /** Goes on by itself. */
  advance: boolean;
  onMove: (by: 1 | -1) => void;
  onToggle: () => void;
  onReload: () => void;
  /** The page, at the size given: that of the screen, enlarged from there. */
  children: (size: Size) => ReactNode;
}) {
  const { t } = useTranslation();
  const step = steps[at];
  const sound = voice ? stepSound(narration.audio_url, step) : null;
  const [heard, setHeard] = useState({ step, ms: 0, over: false });
  // Coming back to a panel, or turning the voice on again, says it from the start.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another sound, even of the same panel
  useEffect(() => setHeard({ step, ms: 0, over: false }), [step, sound]);
  // What was heard of another panel says nothing of this one.
  const { ms, over } = heard.step === step ? heard : { ms: 0, over: false };
  const quiet = voice && !sound;
  const finish = () => setHeard({ step, ms: Number.POSITIVE_INFINITY, over: true });
  useEffect(() => {
    if (!voice || !advance || !(quiet || over)) return;
    const timer = setTimeout(() => onMove(1), quiet ? AUTO_SILENT_MS : AUTO_PAUSE_MS);
    return () => clearTimeout(timer);
  }, [voice, advance, quiet, over, onMove]);

  const nextSide = rightToLeft ? "left" : "right";
  const tap = useTapGesture({
    runOnJS: true,
    maxDistance: 10,
    maxDuration: 300,
    onActivate: (e) => {
      // Taps mostly go on: half of the screen, on the side the story goes to.
      const x = nextSide === "right" ? e.absoluteX : screen.width - e.absoluteX;
      if (x > screen.width / 2) onMove(1);
      else if (x < screen.width / 4) onMove(-1);
      else onToggle();
    },
  });
  const swipe = usePanGesture({
    runOnJS: true,
    maxPointers: 1,
    activeOffsetX: [-20, 20],
    onDeactivate: (e) => {
      if (Math.abs(e.translationX) < SWIPE) return;
      // Like turning a sheet: pulled to the left, what's on the right comes.
      const side = e.translationX < 0 ? "right" : "left";
      onMove(side === nextSide ? 1 : -1);
    },
  });
  const gesture = useSimultaneousGestures(tap, swipe);
  if (!step) return null;
  const area = step.panel === null ? null : narration.pages[step.page]?.panels[step.panel];
  const label = t("reader.pageOf", { page: step.page + 1, total });
  return (
    <>
      <GestureDetector gesture={gesture}>
        <View
          collapsable={false}
          accessible
          accessibilityRole="image"
          accessibilityLabel={[label, ...step.lines.map((l) => l.text)].join(". ")}
          accessibilityActions={[
            { name: "activate", label: t("reader.toggleControls") },
            { name: "next", label: t("reader.nextPanel") },
            { name: "previous", label: t("reader.previousPanel") },
            { name: "retry", label: t("common.retry") },
          ]}
          onAccessibilityAction={(e) => {
            const { actionName } = e.nativeEvent;
            if (actionName === "activate") onToggle();
            else if (actionName === "retry") onReload();
            else onMove(actionName === "next" ? 1 : -1);
          }}
          testID="panel"
          style={[screen, { overflow: "hidden" }]}
        >
          <PanelPage
            // Another page is there at once; on the same one, the eye follows.
            key={step.page}
            page={page}
            area={area ?? null}
            said={sound ? lineAt(step, ms)?.area : undefined}
            screen={screen}
          >
            {children}
          </PanelPage>
        </View>
      </GestureDetector>
      {sound ? (
        <Video
          key={sound}
          source={{ uri: serverUrl(sound) }}
          // Asked for: heard even when the phone is on silent.
          ignoreSilentSwitch="ignore"
          progressUpdateInterval={150}
          // iOS pauses once at the end, and tells the time again then: over stays over.
          onProgress={(e) =>
            setHeard((was) =>
              was.step === step && was.over ? was : { step, ms: e.currentTime * 1000, over: false },
            )
          }
          onEnd={finish}
          // A sound that can't be played doesn't stop the reading.
          onError={finish}
          style={{ position: "absolute", width: 1, height: 1, opacity: 0 }}
        />
      ) : null}
    </>
  );
}

const percent = (n: number) => `${n * 100}%` as DimensionValue;

function PanelPage({
  page,
  area,
  said,
  screen,
  children,
}: {
  page: Size;
  area: readonly number[] | null;
  /** The bubble being read aloud. */
  said?: readonly number[];
  screen: Size;
  children: (size: Size) => ReactNode;
}) {
  const whole = focusPage(page, null, screen);
  const to = focusPage(page, area, screen);
  const scale = whole.width ? to.width / whole.width : 1;
  const x = useSharedValue(to.left);
  const y = useSharedValue(to.top);
  const zoom = useSharedValue(scale);
  useEffect(() => {
    x.value = withTiming(to.left);
    y.value = withTiming(to.top);
    zoom.value = withTiming(scale);
  }, [x, y, zoom, to.left, to.top, scale]);
  const moved = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }, { translateY: y.value }, { scale: zoom.value }],
  }));
  const size = { width: whole.width, height: whole.height };
  const [left = 0, top = 0, width = 1, height = 1] = area ?? [];
  // What's around the panel, in the shade: above, below, and on each side.
  const around: [number, number, number, number][] = [
    [0, 0, 1, top],
    [0, top + height, 1, 1 - top - height],
    [0, top, left, height],
    [left + width, top, 1 - left - width, height],
  ];
  return (
    <Animated.View style={[size, { transformOrigin: "top left" }, moved]}>
      {children(size)}
      {area
        ? around.map(([l, t, w, h], i) => (
            <View
              key={i}
              pointerEvents="none"
              style={{
                position: "absolute",
                left: percent(l),
                top: percent(t),
                width: percent(Math.max(0, w)),
                height: percent(Math.max(0, h)),
                backgroundColor: "#00000080",
              }}
            />
          ))
        : null}
      {said ? (
        <View
          testID="bubble"
          pointerEvents="none"
          style={{
            position: "absolute",
            left: percent(said[0] ?? 0),
            top: percent(said[1] ?? 0),
            width: percent(said[2] ?? 0),
            height: percent(said[3] ?? 0),
            // The same on screen however enlarged the page is.
            borderWidth: 3 / scale,
            borderRadius: 12 / scale,
            borderColor: COLORS.accent,
          }}
        />
      ) : null}
    </Animated.View>
  );
}
