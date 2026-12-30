import { focusPage, type Step } from "@batvision/core/panels";
import { type ReactNode, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { type DimensionValue, View } from "react-native";
import {
  GestureDetector,
  usePanGesture,
  useSimultaneousGestures,
  useTapGesture,
} from "react-native-gesture-handler";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import type { Size } from "./zoom";

/** A finger that goes further than this, sideways, swiped. */
const SWIPE = 45;

/** A comic panel by panel (D136): one stop, and what goes to the others. */
export function Panels({
  step,
  page,
  total,
  screen,
  rightToLeft,
  onMove,
  onToggle,
  onReload,
  children,
}: {
  step: Step;
  page: Size;
  /** Pages of the book. */
  total: number;
  screen: Size;
  rightToLeft: boolean;
  onMove: (by: 1 | -1) => void;
  onToggle: () => void;
  onReload: () => void;
  /** The page, at the size given: that of the screen, enlarged from there. */
  children: (size: Size) => ReactNode;
}) {
  const { t } = useTranslation();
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
  const label = t("reader.pageOf", { page: step.page + 1, total });
  return (
    <GestureDetector gesture={gesture}>
      <View
        collapsable={false}
        accessible
        accessibilityRole="image"
        accessibilityLabel={label}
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
          area={step.area}
          screen={screen}
        >
          {children}
        </PanelPage>
      </View>
    </GestureDetector>
  );
}

const percent = (n: number) => `${n * 100}%` as DimensionValue;

function PanelPage({
  page,
  area,
  screen,
  children,
}: {
  page: Size;
  area: readonly number[] | null;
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
    </Animated.View>
  );
}
