/** What a key of the remote or a gamepad does in a book (D137). Pure, so it's tested without a TV. */
export type ReaderKey =
  /** To what is on that side: the next page or panel, or the previous one. */
  | "left"
  | "right"
  /** Along the page when there's more of it, else the bars. */
  | "up"
  | "down"
  | "next"
  | "previous"
  | "show";

/** With the bars on screen, the arrows move between their buttons. */
export function readerKey(key: string, shown: boolean): ReaderKey | null {
  if (shown) return null;
  switch (key) {
    case "left":
    case "right":
    case "up":
    case "down":
      return key;
    // L1 and R1 on a gamepad (D125).
    case "rewind":
      return "previous";
    case "fastForward":
      return "next";
    case "select":
    case "menu":
    case "info":
      return "show";
    default:
      return null;
  }
}

/** Presses in quick succession on the position bar go further: 1 step, then 5, then 10. */
export function barStep(max: number, repeats: number): number {
  return Math.max(1, Math.floor(max / 100)) * (repeats < 5 ? 1 : repeats < 15 ? 5 : 10);
}
