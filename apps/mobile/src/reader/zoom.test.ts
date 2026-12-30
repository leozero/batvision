import { describe, expect, it } from "@jest/globals";
import { MAX_SCALE, room, settle, zoomAt } from "./zoom";

const screen = { width: 400, height: 800 };
const page = { width: 400, height: 600 };
const start = { scale: 1, x: 0, y: 0 };

describe("zoomAt", () => {
  it("keeps the point under the finger in place", () => {
    const at = { x: 300, y: 200 };
    const view = zoomAt(start, 2, at, screen);
    // The point's place in the page, before and after.
    const before = [at.x - 200, at.y - 400];
    const after = [(at.x - 200 - view.x) / view.scale, (at.y - 400 - view.y) / view.scale];
    expect(after).toEqual(before);
    expect(zoomAt(view, 1, at, screen)).toEqual(start);
  });
});

describe("settle", () => {
  it("leaves no gap at the edges", () => {
    expect(room(400, 400, 1)).toBe(0);
    expect(settle({ scale: 2, x: 900, y: -900 }, page, screen)).toEqual({
      scale: 2,
      x: 200,
      y: -200,
    });
  });

  it("centres a page smaller than the screen, and bounds the scale", () => {
    expect(settle({ scale: 0.4, x: 30, y: 30 }, page, screen)).toEqual(start);
    expect(settle({ scale: 40, x: 0, y: 0 }, page, screen).scale).toBe(MAX_SCALE);
  });
});
