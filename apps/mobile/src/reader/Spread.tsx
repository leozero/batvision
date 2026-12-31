import {
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { View } from "react-native";
import {
  GestureDetector,
  usePanGesture,
  usePinchGesture,
  useSimultaneousGestures,
  useTapGesture,
} from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withDecay,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { room, type Size, settle, TAP_SCALE, zoomAt } from "./zoom";

/** Two taps closer than this are a double tap. */
const DOUBLE_TAP_MS = 260;
/** A distance no finger goes. */
const NEVER = 100_000;
/** The part of the screen, on each side, where a tap turns the page. */
const SIDE = 0.28;
/** The part of the screen a key scrolls: the last lines stay in sight. */
const SCROLL = 0.8;

/** For the remote (D137): goes down or up a page taller than the screen; false at its end. */
export type Scroller = { scroll: (by: 1 | -1) => boolean };

/**
 * The page or pages on screen: pinched or tapped twice to enlarge, dragged to look around,
 * tapped on a side to turn.
 */
export function Spread({
  screen,
  content,
  active,
  onSide,
  onMiddle,
  onZoom,
  scroller,
  children,
}: {
  screen: Size;
  /** The pages' size on screen, together. Taller than the screen, they scroll. */
  content: Size;
  /** On screen, not a neighbour ready ahead. */
  active: boolean;
  onSide: (side: "left" | "right") => void;
  onMiddle: () => void;
  /** Enlarged: the list must not take the drag. */
  onZoom: (zoomed: boolean) => void;
  scroller?: Ref<Scroller>;
  children: (zoomed: boolean) => ReactNode;
}) {
  const [zoomed, setZoomed] = useState(false);
  const tall = content.height > screen.height + 1;
  const top = room(content.height, screen.height, 1);
  const scale = useSharedValue(1);
  const x = useSharedValue(0);
  const y = useSharedValue(top);
  const start = useSharedValue({ scale: 1, x: 0, y: 0 });

  const zoom = useCallback(
    (on: boolean) => {
      setZoomed(on);
      onZoom(on);
    },
    [onZoom],
  );

  // A page left, or laid out anew, is found again from its top.
  useEffect(() => {
    if (active) return;
    scale.value = 1;
    x.value = 0;
    y.value = top;
    if (zoomed) zoom(false);
  }, [active, zoomed, zoom, top, scale, x, y]);

  useImperativeHandle(scroller, () => ({
    scroll: (by) => {
      const from = { scale: scale.value, x: x.value, y: y.value };
      const to = settle({ ...from, y: from.y - by * SCROLL * screen.height }, content, screen);
      if (Math.abs(to.y - from.y) < 1) return false;
      y.value = withTiming(to.y);
      return true;
    },
  }));

  const pinch = usePinchGesture({
    onActivate: () => {
      "worklet";
      cancelAnimation(x);
      cancelAnimation(y);
      start.value = { scale: scale.value, x: x.value, y: y.value };
      scheduleOnRN(zoom, true);
    },
    onUpdate: (e) => {
      "worklet";
      const to = zoomAt(
        start.value,
        Math.max(0.8, start.value.scale * e.scale),
        { x: e.focalX, y: e.focalY },
        screen,
      );
      scale.value = to.scale;
      x.value = to.x;
      y.value = to.y;
    },
    onDeactivate: () => {
      "worklet";
      const to = settle({ scale: scale.value, x: x.value, y: y.value }, content, screen);
      scale.value = withTiming(to.scale);
      x.value = withTiming(to.x);
      y.value = withTiming(to.y);
      if (to.scale < 1.02) scheduleOnRN(zoom, false);
    },
  });

  const pan = usePanGesture({
    enabled: zoomed || tall,
    maxPointers: 1,
    // Not enlarged, a tall page only scrolls up and down: sideways turns it.
    activeOffsetX: zoomed ? [-4, 4] : [-NEVER, NEVER],
    activeOffsetY: zoomed ? [-4, 4] : [-8, 8],
    failOffsetX: zoomed ? [-NEVER, NEVER] : [-12, 12],
    onActivate: () => {
      "worklet";
      cancelAnimation(x);
      cancelAnimation(y);
      start.value = { scale: scale.value, x: x.value, y: y.value };
    },
    onUpdate: (e) => {
      "worklet";
      const to = settle(
        {
          scale: scale.value,
          x: start.value.x + e.translationX,
          y: start.value.y + e.translationY,
        },
        content,
        screen,
      );
      x.value = to.x;
      y.value = to.y;
    },
    onDeactivate: (e) => {
      "worklet";
      const w = room(content.width, screen.width, scale.value);
      const h = room(content.height, screen.height, scale.value);
      x.value = withDecay({ velocity: e.velocityX, clamp: [-w, w] });
      y.value = withDecay({ velocity: e.velocityY, clamp: [-h, h] });
    },
  });

  // A tap on a side turns at once, in the middle it waits: it may be the first of two.
  const waiting = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(waiting.current), []);
  const onTap = (at: { x: number; y: number }) => {
    if (!zoomed && at.x < screen.width * SIDE) return onSide("left");
    if (!zoomed && at.x > screen.width * (1 - SIDE)) return onSide("right");
    if (waiting.current === undefined) {
      waiting.current = setTimeout(() => {
        waiting.current = undefined;
        onMiddle();
      }, DOUBLE_TAP_MS);
      return;
    }
    clearTimeout(waiting.current);
    waiting.current = undefined;
    const now = { scale: scale.value, x: x.value, y: y.value };
    const to = zoomed
      ? { scale: 1, x: 0, y: settle({ ...now, scale: 1 }, content, screen).y }
      : settle(zoomAt(now, TAP_SCALE, at, screen), content, screen);
    scale.value = withTiming(to.scale);
    x.value = withTiming(to.x);
    y.value = withTiming(to.y);
    zoom(!zoomed);
  };
  const tap = useTapGesture({
    runOnJS: true,
    maxDistance: 10,
    maxDuration: 300,
    // On the screen, not on the page: it may still be sliding in from a side.
    onActivate: (e) => onTap({ x: e.absoluteX, y: e.absoluteY }),
  });

  const moved = useAnimatedStyle(() => ({
    transform: [{ translateX: x.value }, { translateY: y.value }, { scale: scale.value }],
  }));
  return (
    <GestureDetector gesture={useSimultaneousGestures(pinch, pan, tap)}>
      <View
        collapsable={false}
        style={[screen, { alignItems: "center", justifyContent: "center", overflow: "hidden" }]}
      >
        <Animated.View style={[content, { flexDirection: "row" }, moved]}>
          {children(zoomed)}
        </Animated.View>
      </View>
    </GestureDetector>
  );
}
