import { type ComponentProps, createContext, useContext, useState } from "react";
import {
  Pressable as NativePressable,
  Platform,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { COLORS } from "../lib/colors";
import { IS_TV } from "../lib/tv";

type Props = Omit<ComponentProps<typeof NativePressable>, "style"> & {
  style?: StyleProp<ViewStyle>;
  /**
   * A card (a poster, an episode's still): the ring goes around its picture, which calls
   * `useFocusRing()`, rather than around the whole card with its title.
   */
  ringOnChild?: boolean;
  /** The element shows the remote by itself (a fill, D128): no ring. */
  noRing?: boolean;
};

/**
 * Where the remote is (D112): an amber ring drawn just outside the element, following its
 * rounded corners.
 */
const RING: ViewStyle = {
  outlineColor: COLORS.accent,
  outlineStyle: "solid",
  outlineWidth: 3,
  outlineOffset: 3,
};
/** A picture also grows a little. */
const PICTURE: ViewStyle = { ...RING, transform: [{ scale: 1.04 }] };

const Focused = createContext(false);

/** The ring for the picture of a card whose Pressable has `ringOnChild`. */
export function useFocusRing(): ViewStyle | null {
  return useContext(Focused) ? PICTURE : null;
}

/**
 * Android only gives an element focus while it is driven by keys (a remote, a gamepad, a
 * keyboard, D125): a touch takes it away. Its ring shows there; iOS gets the plain Pressable.
 */
const RINGS = IS_TV || Platform.OS === "android";

/**
 * React Native's Pressable, which shows which element the remote or the gamepad is on.
 */
export function Pressable({
  style,
  onFocus,
  onBlur,
  ringOnChild,
  noRing,
  children,
  ...props
}: Props) {
  const [focused, setFocused] = useState(false);
  if (!RINGS)
    return (
      <NativePressable style={style} onFocus={onFocus} onBlur={onBlur} {...props}>
        {children}
      </NativePressable>
    );
  return (
    <NativePressable
      {...props}
      onFocus={(e) => {
        setFocused(true);
        onFocus?.(e);
      }}
      onBlur={(e) => {
        setFocused(false);
        onBlur?.(e);
      }}
      style={[style, focused && !ringOnChild && !noRing ? RING : null]}
    >
      {(state) => (
        <Focused.Provider value={focused}>
          {typeof children === "function" ? children(state) : children}
        </Focused.Provider>
      )}
    </NativePressable>
  );
}
