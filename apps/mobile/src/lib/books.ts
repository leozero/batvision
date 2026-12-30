import { fullTitle, secondLine, volumeLabel } from "@batvision/core/books";
import type { TFunction } from "i18next";
import type { PosterBadges } from "../components/ui";
import { type Schemas, serverUrl } from "./api";
import type { SyncItem } from "./sync";

export type BookCard = {
  key: string;
  href: string;
  title: string;
  subtitle?: string | null;
  poster: string;
  progress?: number;
  badges: PosterBadges;
};

/** A series or a lone book, on the shelf, the home page or in a search (D130). */
export function shelfCard(t: TFunction, item: Schemas["ShelfItem"]): BookCard {
  const series = item.kind === "series";
  const volume = volumeLabel(t, item.number);
  return {
    key: `${item.kind}-${item.id}`,
    href: series ? `/book-series/${item.id}` : `/book/${item.id}`,
    title: volume ? `${item.title} · ${volume}` : item.title,
    subtitle: series ? t("books.count", { count: item.book_count }) : item.author,
    poster: serverUrl(item.cover_url),
    progress: item.progress || undefined,
    badges: {
      kind: series ? "book-series" : "book",
      id: item.id,
      watched: item.unread_count === 0,
      unread: series ? item.unread_count : undefined,
    },
  };
}

/** A book kept on this device, as the list of downloads names it (D132). */
export function keptTitle(t: TFunction, { kind, meta }: SyncItem): string {
  const volume = kind === "book" ? volumeLabel(t, meta.number) : null;
  return volume ? `${meta.title} · ${volume}` : meta.title;
}

/** "Continue reading": opens the book itself. */
export function readingCard(t: TFunction, book: Schemas["BookSummary"]): BookCard {
  return {
    key: `reading-${book.id}`,
    href: `/read/${book.id}`,
    title: fullTitle(t, book),
    subtitle: secondLine(t, book),
    poster: serverUrl(book.cover_url),
    progress: book.progress || undefined,
    badges: { kind: "book", id: book.id },
  };
}
