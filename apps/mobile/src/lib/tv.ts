import { Platform } from "react-native";

/**
 * Running on Android TV (D109): the same app, driven by a remote. No downloads, no touch,
 * a sidebar instead of the tab bar, sign-in by code (D110, D111, D112).
 */
export const IS_TV = Platform.isTV;

/**
 * On a TV, vertical lists keep the remote's element clear of the screen's top and bottom
 * (Android keeps a focused view this far from a fading edge), and fade at the bottom only:
 * React Native draws its fades whatever the scroll position (D112).
 */
export const TV_EDGE = IS_TV ? { start: 0, end: 96 } : undefined;

/** The bottom padding of those lists: on a TV, room to lift the last element out of the fade. */
export function tvTail(phone: string): string {
  return IS_TV ? "pb-28" : phone;
}

/**
 * Sizes for the TV's own screens (D128), in points: a 1080p TV is 960 × 540 points, read
 * from 3 m. No text under 12 (24 pixels), titles from 18; the screen's edges may be cut
 * (overscan), so text keeps 48 from the sides and 27 from the top and bottom.
 */
export const TV_SIZE = {
  /** The rail, folded: icons only. */
  rail: 56,
  /** The rail, open while the remote is in it. */
  railOpen: 200,
  /** From the folded rail to the content's left edge. */
  inset: 32,
  /** Top and bottom margin. */
  edgeY: 27,
  /** Smallest text: years, episode codes, hints. */
  small: 12,
  body: 15,
  rowTitle: 18,
  title: 44,
  /** A resume card (16:9) and a poster (2:3) in a row. */
  cardWidth: 192,
  posterWidth: 100,
  gap: 16,
} as const;

/** The gap between a poster and its title: on a TV, the ring and the zoom need room. */
export function tvGap(phone: string): string {
  return IS_TV ? "mt-4" : phone;
}
