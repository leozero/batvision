/** Where a picture is on the screen: moved from its centred place, then enlarged there. */
export type View = { scale: number; x: number; y: number };
export type Size = { width: number; height: number };

export const MAX_SCALE = 5;
/** What a double tap enlarges to. */
export const TAP_SCALE = 2.5;

/** How far a picture may move from the centre before it leaves a gap at an edge. */
export function room(content: number, screen: number, scale: number): number {
  "worklet";
  return Math.max(0, (content * scale - screen) / 2);
}

/** Keeps the picture over the screen, and its size in bounds. */
export function settle(view: View, content: Size, screen: Size): View {
  "worklet";
  const scale = Math.min(MAX_SCALE, Math.max(1, view.scale));
  const x = room(content.width, screen.width, scale);
  const y = room(content.height, screen.height, scale);
  return {
    scale,
    x: Math.min(x, Math.max(-x, view.x)),
    y: Math.min(y, Math.max(-y, view.y)),
  };
}

/** Enlarges to `scale` around a point of the screen: what is under the finger stays there. */
export function zoomAt(
  view: View,
  scale: number,
  at: { x: number; y: number },
  screen: Size,
): View {
  "worklet";
  const ratio = scale / view.scale;
  const fromX = at.x - screen.width / 2;
  const fromY = at.y - screen.height / 2;
  return {
    scale,
    x: fromX - (fromX - view.x) * ratio,
    y: fromY - (fromY - view.y) * ratio,
  };
}
