import { focusPage, type Rect } from "@batvision/core/panels";
import type { ReactNode } from "react";

const percent = ([left = 0, top = 0, width = 1, height = 1]: readonly number[]) => ({
  left: `${left * 100}%`,
  top: `${top * 100}%`,
  width: `${width * 100}%`,
  height: `${height * 100}%`,
});

/** A page brought to one of its panels, what's around in the shade (D134). */
export function PanelPage({
  page,
  area,
  said,
  screen,
  children,
}: {
  page: { width: number; height: number };
  /** The panel, or null for the whole page. */
  area: readonly number[] | null;
  /** The bubble being read aloud. */
  said?: readonly number[];
  screen: { width: number; height: number };
  children: ReactNode;
}) {
  if (!screen.width || !screen.height) return null;
  const at: Rect = focusPage(page, area, screen);
  return (
    <div className="absolute inset-0 overflow-hidden">
      <div
        data-testid="panel-page"
        style={at}
        className="absolute transition-[left,top,width,height] duration-300 ease-out motion-reduce:transition-none"
      >
        {children}
        {area ? (
          <div
            data-testid="panel"
            style={percent(area)}
            className="pointer-events-none absolute shadow-[0_0_0_200vmax_rgb(0_0_0/0.5)] transition-[left,top,width,height] duration-300 ease-out motion-reduce:transition-none"
          />
        ) : null}
        {said ? (
          <div
            data-testid="bubble"
            style={percent(said)}
            className="pointer-events-none absolute rounded-xl ring-3 ring-accent"
          />
        ) : null}
      </div>
    </div>
  );
}
