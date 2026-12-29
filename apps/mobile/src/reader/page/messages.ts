import type { EpubLayout, LinkTarget, Theme } from "@batvision/core/epub";

/** What the app and the page inside its WebView tell each other (D131). */

export type Place = { section: number; fraction: number; fragment?: string };

export type Look = {
  layout: EpubLayout;
  theme: Theme;
  size: number;
  /** Space above and below the text. */
  top: number;
  bottom: number;
};

export type ToPage =
  | {
      type: "open";
      /** The server the documents' addresses are on. */
      origin: string;
      /** The book is on this device (D132): the page asks the app for its files. */
      local: boolean;
      documents: string[];
      place: Place;
      look: Look;
      labels: { previous: string; next: string };
    }
  | { type: "look"; look: Look }
  | { type: "go"; place: Place }
  | { type: "turn"; step: 1 | -1 }
  /** A file asked for; `null` when the book doesn't have it. */
  | { type: "file"; path: string; as: FileForm; data: string | null };

export type FileForm = "text" | "base64";

export type FromPage =
  | { type: "ready" }
  /** Where the reader is, now that the page is laid out. */
  | {
      type: "place";
      section: number;
      fraction: number;
      page: number;
      count: number;
      rightToLeft: boolean;
      /** The reader moved: worth saving. */
      moved: boolean;
      /** The last page of the book is on screen. */
      last: boolean;
    }
  /** Turned past the last page. */
  | { type: "end" }
  | { type: "turning" }
  | { type: "tap" }
  | { type: "link"; url: Extract<LinkTarget, { kind: "web" }>["url"] }
  /** A chapter didn't load. */
  | { type: "failed" }
  /** A file of a book kept on this device, from the root of its archive. */
  | { type: "file"; path: string; as: FileForm };
