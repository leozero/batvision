import { describe, expect, it } from "vitest";
import { focusPage, lineAt, panelSteps, stepOfPage, stepSound } from "./panels";

const line = (panel: number | null, start: number, end: number) => ({
  panel,
  area: [0, 0, 0.1, 0.1],
  text: "a",
  start,
  end,
});
const right = [0.5, 0, 0.5, 0.5];
const left = [0, 0, 0.5, 0.5];

describe("panelSteps", () => {
  it("stops on each panel, and once on pages without any", () => {
    const steps = panelSteps(
      [
        { panels: [], lines: [line(null, 0, 10)] },
        { panels: [right, left], lines: [line(0, 10, 20), line(0, 20, 30)] },
        // One panel is the page.
        { panels: [[0, 0, 1, 1]], lines: [line(0, 30, 40)] },
      ],
      // A fourth page isn't prepared yet.
      4,
    );
    expect(steps.map((s) => [s.page, s.panel, s.lines.length])).toEqual([
      [0, null, 1],
      [1, 0, 2],
      [1, 1, 0],
      [2, null, 1],
      [3, null, 0],
    ]);
    expect(stepOfPage(steps, 2)).toBe(3);
    expect(stepOfPage(steps, 9)).toBe(0);
  });
});

describe("focusPage", () => {
  const page = { width: 1000, height: 1500 };
  const screen = { width: 1200, height: 900 };

  it("shows a page whole without a panel", () => {
    expect(focusPage(page, null, screen)).toEqual({ left: 300, top: 0, width: 600, height: 900 });
  });

  it("leaves some room around a panel", () => {
    const area = [0.3, 0.4, 0.4, 0.4];
    const at = focusPage(page, area, screen);
    expect(0.4 * at.height).toBeCloseTo(0.8 * screen.height);
    expect(at.top + 0.6 * at.height).toBeCloseTo(screen.height / 2);
  });

  it("doesn't enlarge a small panel too much, nor shrink the page for a large one", () => {
    expect(focusPage(page, [0.4, 0.4, 0.05, 0.05], screen).height).toBeCloseTo(2.2 * 900);
    expect(focusPage(page, [0, 0, 1, 1], screen).height).toBe(900);
  });

  it("keeps the page's edge on the screen's, the panel still whole", () => {
    const phone = { width: 400, height: 800 };
    const at = focusPage(page, [0.5, 0, 0.5, 0.3], phone);
    expect(at.left).toBeCloseTo(phone.width - at.width);
    expect(at.left + 0.5 * at.width).toBeGreaterThanOrEqual(0);
  });
});

describe("the voice", () => {
  const [step] = panelSteps(
    [{ panels: [], lines: [line(null, 800, 8800), line(null, 8800, 9600)] }],
    1,
  );

  it("is one sound for the lines of a panel", () => {
    expect(stepSound("/a", step)).toBe("/a/800-9600.mp3");
    expect(stepSound("/a", { page: 0, panel: 1, lines: [] })).toBeNull();
    expect(stepSound("/a", undefined)).toBeNull();
  });

  it("tells which line is being said", () => {
    expect(lineAt(step, 0)?.start).toBe(800);
    expect(lineAt(step, 999)?.start).toBe(800);
    expect(lineAt(step, 1000)?.start).toBe(8800);
    expect(lineAt(undefined, 0)).toBeUndefined();
  });
});
