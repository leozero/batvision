/** Reading books (D130): which pages go together, their size on screen, and positions. */

import type { Schemas } from "@batvision/api-client";

type Book = Schemas["BookSummary"];
type Translate = (key: string, options: Record<string, unknown>) => string;

/** "Tome 12", or null for a book without a number. */
export function volumeLabel(t: Translate, number: number | null | undefined): string | null {
  return number === null || number === undefined ? null : t("books.volume", { number });
}

/** A book among its series': its volume for a comic, its title for an ebook. */
export function shortTitle(t: Translate, book: Book): string {
  return (book.format === "cbz" && volumeLabel(t, book.number)) || book.title;
}

/** A comic anywhere else: "Berserk · Tome 12". */
export function comicTitle(
  t: Translate,
  comic: Pick<Book, "title" | "series_title" | "number">,
): string {
  const volume = volumeLabel(t, comic.number);
  const title = comic.series_title ?? comic.title;
  return volume ? `${title} · ${volume}` : title;
}

/** A book anywhere else: a comic by its volume, an ebook by its title. */
export function fullTitle(t: Translate, book: Book): string {
  return book.format === "epub" ? book.title : comicTitle(t, book);
}

/** What the title leaves out: a comic's own title, an ebook's volume or author. */
export function secondLine(t: Translate, book: Book): string | null | undefined {
  if (book.format === "cbz") return book.subtitle;
  return (book.series_id && volumeLabel(t, book.number)) || book.author;
}

/** The entry of the contents being read: the chapter, not a heading inside it. */
export function chapterOf(toc: readonly { section: number }[], section: number): number {
  return toc.reduce(
    (best, e, i) => (e.section <= section && e.section > (toc[best]?.section ?? -1) ? i : best),
    -1,
  );
}

export type PageSize = { width: number; height: number };

/**
 * Pages shown together. In double pages, the cover is alone, then pages go by two; a wide
 * page (a spread scanned as one image) is alone, and so is the page left before it.
 */
export function spreads(pages: readonly PageSize[], double: boolean): number[][] {
  if (!double) return pages.map((_, i) => [i]);
  const wide = (i: number) => {
    const page = pages[i];
    return !!page && page.width > page.height;
  };
  const out: number[][] = [];
  for (let i = 0; i < pages.length; ) {
    const pair = i > 0 && i + 1 < pages.length && !wide(i) && !wide(i + 1);
    out.push(pair ? [i, i + 1] : [i]);
    i += pair ? 2 : 1;
  }
  return out;
}

/** Index of the spread that shows a page (the last one for a page past the end). */
export function spreadOf(groups: readonly number[][], page: number): number {
  const found = groups.findIndex((g) => g.includes(page));
  return found >= 0 ? found : Math.max(0, groups.length - 1);
}

/** Whether pages fit in the screen whole, or fill its width (and scroll). */
export type Fit = "page" | "width";

/** Size on screen of pages side by side, at the same height. */
export function fitPages(
  pages: readonly PageSize[],
  screen: PageSize,
  fit: Fit,
): { width: number; height: number }[] {
  const ratios = pages.map((p) => (p.width > 0 && p.height > 0 ? p.width / p.height : 2 / 3));
  const total = ratios.reduce((sum, r) => sum + r, 0);
  if (total === 0) return [];
  const full = screen.width / total;
  const height = fit === "width" ? full : Math.min(full, screen.height);
  return ratios.map((r) => ({ width: r * height, height }));
}

/** How far in a book (0 to 1) a place is: `fraction` of document `section`, by text size. */
export function bookProgress(sizes: readonly number[], section: number, fraction: number): number {
  const total = sizes.reduce((sum, s) => sum + s, 0);
  if (total <= 0) return 0;
  const before = sizes.slice(0, section).reduce((sum, s) => sum + s, 0);
  return Math.min(1, (before + (sizes[section] ?? 0) * fraction) / total);
}

/** The place a progress stands for: the reverse of `bookProgress`. */
export function placeAt(
  sizes: readonly number[],
  progress: number,
): { section: number; fraction: number } {
  const total = sizes.reduce((sum, s) => sum + s, 0);
  let left = Math.min(1, Math.max(0, progress)) * total;
  for (const [section, size] of sizes.entries()) {
    if (left < size) return { section, fraction: left / size };
    left -= size;
  }
  return { section: Math.max(0, sizes.length - 1), fraction: 1 };
}

/** Screen page (from 0) of a place in a document that takes `count` of them. */
export function pageAt(fraction: number, count: number): number {
  // The margin makes up for `page / count * count` falling just under `page`.
  return Math.min(Math.max(1, count) - 1, Math.max(0, Math.floor(fraction * count + 1e-6)));
}
