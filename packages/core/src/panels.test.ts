import { describe, expect, it } from "vitest";
import { focusPage, panelSteps, stepOfPage } from "./panels";

const right = [0.5, 0, 0.5, 0.5];
const left = [0, 0, 0.5, 0.5];

describe("panelSteps", () => {
  it("stops on each panel, and once on pages without any", () => {
    // One panel is the page, and a fourth page isn't prepared yet.
    const steps = panelSteps([[], [right, left], [[0, 0, 1, 1]]], 4);
    expect(steps).toEqual([
      { page: 0, area: null },
      { page: 1, area: right },
      { page: 1, area: left },
      { page: 2, area: null },
      { page: 3, area: null },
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
