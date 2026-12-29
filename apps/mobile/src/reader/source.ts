import type { Schemas } from "../lib/api";
import { BatvisionSync } from "../lib/sync";
import { IS_TV } from "../lib/tv";

/** The files of a book kept on this device (D132). */
export type LocalFiles = {
  /** `file://…/`. */
  folder: string;
  /** Told apart from an earlier file of the same book, whose pages had the same names. */
  contentId: string;
  /** CBZ: the pages, in order. EPUB: everything in it. */
  files: Schemas["PackedFile"][];
};

export type BookSource = { open: Schemas["OpenBook"]; local: LocalFiles | null };

/** How long the server has to say what was read elsewhere, before the book opens. */
const PATIENCE_MS = 2_000;

function read(id: number): BookSource | null {
  const kept = BatvisionSync.localBook(id);
  if (!kept) return null;
  try {
    const { open, files, content_id } = JSON.parse(kept.book) as Schemas["OfflineBook"];
    return {
      open: {
        ...open,
        section: kept.section,
        section_progress: kept.sectionProgress,
        right_to_left: kept.rightToLeft,
      },
      local: {
        // Java writes `file:/data/…`.
        folder: `${kept.folder.replace(/^file:\/+/, "file:///").replace(/\/$/, "")}/`,
        contentId: content_id,
        files,
      },
    };
  } catch {
    return null;
  }
}

/** This device's copy of a book, at the latest position known, or `null`. */
export async function localSource(id: number): Promise<BookSource | null> {
  if (IS_TV || !BatvisionSync.localBook(id)) return null;
  await Promise.race([
    BatvisionSync.refreshBook(id).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, PATIENCE_MS)),
  ]);
  return read(id);
}
