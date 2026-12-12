/** One option of a player menu, as keyboard navigation sees it. */
export type MenuEntry = { group: number; checked: boolean };

/**
 * Where a key moves the focus in a player menu (WAI-ARIA menu pattern): up and down
 * through every option, wrapping; Home and End to the ends; left and right to the chosen
 * option of the column beside (audio ↔ subtitles, version ↔ quality). `null`: not a move.
 */
export function menuMove(key: string, current: number, entries: MenuEntry[]): number | null {
  const count = entries.length;
  if (count === 0) return null;
  switch (key) {
    case "ArrowDown":
      return current < 0 ? 0 : (current + 1) % count;
    case "ArrowUp":
      return current < 0 ? count - 1 : (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    case "ArrowLeft":
    case "ArrowRight": {
      const groups = [...new Set(entries.map((e) => e.group))];
      if (groups.length < 2) return null;
      const here = groups.indexOf(entries[current]?.group ?? groups[0]);
      const step = key === "ArrowRight" ? 1 : -1;
      const target = groups[(here + step + groups.length) % groups.length];
      const inTarget = entries.flatMap((e, i) => (e.group === target ? [i] : []));
      return inTarget.find((i) => entries[i]?.checked) ?? inTarget[0] ?? null;
    }
    default:
      return null;
  }
}

/** The option to focus when a menu opens: the chosen one, else the first. */
export function menuStart(entries: MenuEntry[]): number | null {
  if (entries.length === 0) return null;
  const checked = entries.findIndex((e) => e.checked);
  return Math.max(checked, 0);
}
