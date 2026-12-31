import { describe, expect, it } from "@jest/globals";
import { barStep, readerKey } from "./keys";

describe("readerKey", () => {
  it("turns with the arrows and the shoulder buttons, and shows the bars with OK", () => {
    expect(readerKey("left", false)).toBe("left");
    expect(readerKey("down", false)).toBe("down");
    expect(readerKey("fastForward", false)).toBe("next");
    expect(readerKey("rewind", false)).toBe("previous");
    for (const key of ["select", "menu", "info"]) expect(readerKey(key, false)).toBe("show");
    expect(readerKey("focus", false)).toBeNull();
  });

  it("leaves the keys to the buttons once the bars show", () => {
    for (const key of ["left", "up", "select", "fastForward"])
      expect(readerKey(key, true)).toBeNull();
  });
});

describe("barStep", () => {
  it("goes page by page in a comic, further when pressed again and again", () => {
    expect([0, 5, 15].map((repeats) => barStep(199, repeats))).toEqual([1, 5, 10]);
  });

  it("goes by hundredths of an ebook", () => {
    expect(barStep(1000, 0)).toBe(10);
  });
});
