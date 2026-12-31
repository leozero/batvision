/** Reading a comic panel by panel (D136). */

import { fitPages, type PageSize } from "./books";

/** [left, top, width, height], each from 0 to 1 of the page. */
type Area = readonly number[];

/** What a tap or a key goes to: a panel, or a whole page when `area` is null. */
export type Step = { page: number; area: Area | null };

/** All the stops of a book. A page without panels, or not prepared yet, is one stop. */
export function panelSteps(prepared: readonly (readonly Area[])[], pages: number): Step[] {
  const steps: Step[] = [];
  for (let page = 0; page < pages; page++) {
    const panels = prepared[page] ?? [];
    if (panels.length < 2) steps.push({ page, area: null });
    else for (const area of panels) steps.push({ page, area });
  }
  return steps;
}

/** The first stop of a page. */
export function stepOfPage(steps: readonly Step[], page: number): number {
  return Math.max(
    0,
    steps.findIndex((s) => s.page === page),
  );
}

/** The part of the screen a panel takes at most: the rest shows what's around it. */
const SHARE = 0.8;
/** The most a page is enlarged, over its size when it fits the screen whole. */
const LARGEST = 2.2;

export type Rect = { left: number; top: number; width: number; height: number };

/**
 * Where the page goes for a panel to be in the middle of the screen, with some of what's
 * around. The page never leaves a side of the screen empty while it could fill it.
 */
export function focusPage(page: PageSize, area: Area | null, screen: PageSize): Rect {
  const [whole] = fitPages([page], screen, "page");
  if (!whole) return { left: 0, top: 0, width: 0, height: 0 };
  const [left = 0, top = 0, width = 1, height = 1] = area ?? [];
  const zoom = !area
    ? 1
    : Math.min(
        LARGEST,
        (SHARE * screen.width) / Math.max(1, width * whole.width),
        (SHARE * screen.height) / Math.max(1, height * whole.height),
      );
  const size = { width: whole.width * Math.max(1, zoom), height: whole.height * Math.max(1, zoom) };
  const place = (center: number, length: number, room: number) =>
    length <= room
      ? (room - length) / 2
      : Math.min(0, Math.max(room - length, room / 2 - center * length));
  return {
    left: place(left + width / 2, size.width, screen.width),
    top: place(top + height / 2, size.height, screen.height),
    ...size,
  };
}
