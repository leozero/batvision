/** Reading a comic panel by panel, and aloud (D134). */

import type { Schemas } from "@batvision/api-client";
import { fitPages, type PageSize } from "./books";

type Narrated = Schemas["NarratedPage"];
type Line = Schemas["NarratedLine"];

/** What a tap or a key goes to: a panel, or a whole page when `panel` is null. */
export type Step = { page: number; panel: number | null; lines: Line[] };

/** All the stops of a book. A page without panels, or not prepared yet, is one stop. */
export function panelSteps(narrated: readonly Narrated[], pages: number): Step[] {
  const steps: Step[] = [];
  for (let page = 0; page < pages; page++) {
    const { panels, lines } = narrated[page] ?? { panels: [], lines: [] };
    if (panels.length < 2) {
      steps.push({ page, panel: null, lines });
      continue;
    }
    for (const panel of panels.keys())
      steps.push({ page, panel, lines: lines.filter((l) => (l.panel ?? 0) === panel) });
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
export function focusPage(page: PageSize, area: readonly number[] | null, screen: PageSize): Rect {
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

/** Bytes of MP3 to a millisecond: the server's are at 64 kbit/s throughout. */
const BYTES_PER_MS = 8;

/** The sound of a stop, or null when nothing is said there. */
export function stepSound(audioUrl: string, step: Step | undefined): string | null {
  const [first, last] = [step?.lines[0], step?.lines.at(-1)];
  return first && last ? `${audioUrl}/${first.start}-${last.end}.mp3` : null;
}

/** The line being said, `ms` into the sound of a stop. */
export function lineAt(step: Step | undefined, ms: number): Line | undefined {
  const first = step?.lines[0];
  if (!first) return undefined;
  return step.lines.filter((l) => (l.start - first.start) / BYTES_PER_MS <= ms).at(-1);
}

/** Before going on by itself: after the last word, or on a panel where nobody speaks. */
export const AUTO_PAUSE_MS = 500;
export const AUTO_SILENT_MS = 2500;
