import { describe, expect, it } from "vitest";
import {
  bookProgress,
  chapterOf,
  fitPages,
  fullTitle,
  pageAt,
  placeAt,
  secondLine,
  shortTitle,
  spreadOf,
  spreads,
} from "./books";

const tall = { width: 1000, height: 1500 };
const wide = { width: 2000, height: 1500 };

describe("spreads", () => {
  it("shows one page at a time by default", () => {
    expect(spreads([tall, wide, tall], false)).toEqual([[0], [1], [2]]);
  });

  it("leaves the cover alone, then pairs pages", () => {
    expect(spreads([tall, tall, tall, tall], true)).toEqual([[0], [1, 2], [3]]);
  });

  it("leaves wide pages alone, and the page before them", () => {
    expect(spreads([tall, tall, wide, tall, tall], true)).toEqual([[0], [1], [2], [3, 4]]);
  });

  it("finds the spread of a page", () => {
    const groups = spreads([tall, tall, tall, tall], true);
    expect(spreadOf(groups, 2)).toBe(1);
    expect(spreadOf(groups, 99)).toBe(2);
    expect(spreadOf([], 0)).toBe(0);
  });
});

describe("fitPages", () => {
  it("fits pages whole, at the same height", () => {
    expect(fitPages([tall], { width: 3000, height: 900 }, "page")).toEqual([
      { width: 600, height: 900 },
    ]);
    const pair = fitPages([tall, tall], { width: 800, height: 900 }, "page");
    expect(pair[0]?.width).toBeCloseTo(400);
    expect(pair[0]?.height).toBeCloseTo(600);
  });

  it("fills the width, however tall", () => {
    const [page] = fitPages([tall], { width: 1200, height: 900 }, "width");
    expect(page?.width).toBeCloseTo(1200);
    expect(page?.height).toBeCloseTo(1800);
  });
});

describe("positions in an ebook", () => {
  const sizes = [100, 800, 100];

  it("goes both ways", () => {
    expect(bookProgress(sizes, 1, 0.5)).toBeCloseTo(0.5);
    expect(placeAt(sizes, 0.5)).toEqual({ section: 1, fraction: 0.5 });
    expect(placeAt(sizes, 1)).toEqual({ section: 2, fraction: 1 });
    expect(placeAt([], 0.3)).toEqual({ section: 0, fraction: 1 });
  });

  it("finds the same screen page back, and the last one for the end", () => {
    for (let count = 1; count < 60; count++)
      for (let page = 0; page < count; page++) expect(pageAt(page / count, count)).toBe(page);
    expect(pageAt(1, 12)).toBe(11);
    expect(pageAt(0.5, 0)).toBe(0);
  });
});

describe("names", () => {
  const t = (_: string, options: Record<string, unknown>) => `Tome ${options.number}`;
  const comic = {
    id: 1,
    format: "cbz" as const,
    title: "Berserk",
    subtitle: "Le Faucon",
    number: 12,
    author: "Miura",
    series_id: 3,
    series_title: "Berserk",
    cover_url: "",
    progress: 0,
    read: false,
    added_at: 0,
  };
  const ebook = { ...comic, format: "epub" as const, title: "Fondation", subtitle: null };

  it("calls a comic by its volume, an ebook by its title", () => {
    expect([shortTitle(t, comic), fullTitle(t, comic), secondLine(t, comic)]).toEqual([
      "Tome 12",
      "Berserk · Tome 12",
      "Le Faucon",
    ]);
    expect([shortTitle(t, ebook), fullTitle(t, ebook), secondLine(t, ebook)]).toEqual([
      "Fondation",
      "Fondation",
      "Tome 12",
    ]);
    expect(secondLine(t, { ...ebook, series_id: null })).toBe("Miura");
  });

  it("falls back to the title without a number", () => {
    const lone = { ...comic, number: null, series_id: null, series_title: null };
    expect([shortTitle(t, lone), fullTitle(t, lone)]).toEqual(["Berserk", "Berserk"]);
  });
});

describe("chapterOf", () => {
  it("is the chapter's entry, not a heading inside it", () => {
    const toc = [{ section: 1 }, { section: 3 }, { section: 3 }, { section: 6 }];
    expect([0, 1, 2, 3, 5, 9].map((s) => chapterOf(toc, s))).toEqual([-1, 0, 0, 1, 1, 3]);
  });
});
