import { describe, expect, it } from "vitest";
import { type MenuEntry, menuMove, menuStart } from "./menuNav";

// Audio: two tracks, the second playing. Subtitles: off, French (chosen), English.
const tracks: MenuEntry[] = [
  { group: 0, checked: false },
  { group: 0, checked: true },
  { group: 1, checked: false },
  { group: 1, checked: true },
  { group: 1, checked: false },
];

describe("player menu keys", () => {
  it("go up and down through every option, wrapping", () => {
    expect(menuMove("ArrowDown", 1, tracks)).toBe(2);
    expect(menuMove("ArrowDown", 4, tracks)).toBe(0);
    expect(menuMove("ArrowUp", 0, tracks)).toBe(4);
    expect(menuMove("Home", 3, tracks)).toBe(0);
    expect(menuMove("End", 0, tracks)).toBe(4);
  });

  it("jump to the chosen option of the column beside", () => {
    expect(menuMove("ArrowRight", 0, tracks)).toBe(3);
    expect(menuMove("ArrowLeft", 4, tracks)).toBe(1);
    // Two columns: left from the first wraps to the second.
    expect(menuMove("ArrowLeft", 1, tracks)).toBe(3);
  });

  it("land on the first option of a column with nothing chosen", () => {
    const entries = [...tracks.slice(0, 2), { group: 1, checked: false }];
    expect(menuMove("ArrowRight", 1, entries)).toBe(2);
  });

  it("leave other keys and single columns alone", () => {
    expect(menuMove("Enter", 0, tracks)).toBeNull();
    expect(menuMove("ArrowRight", 0, tracks.slice(0, 2))).toBeNull();
    expect(menuMove("ArrowDown", 0, [])).toBeNull();
  });

  it("start on the chosen option", () => {
    expect(menuStart(tracks)).toBe(1);
    expect(menuStart([{ group: 0, checked: false }])).toBe(0);
    expect(menuStart([])).toBeNull();
  });
});
