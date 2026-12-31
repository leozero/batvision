import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { api, call, type Schemas } from "../lib/api";
import { invalidateBooks } from "../lib/queries";
import { BatvisionSync } from "../lib/sync";
import { IS_TV } from "../lib/tv";

type Position = Schemas["BookProgressRequest"];

/** Pages turned in a row are saved once, when they stop. */
const DELAY_MS = 800;

/**
 * Saves the position in a book. Only called when the reader moves: a book left open on one
 * device never overwrites what was read since on another. A position that couldn't be sent
 * goes with the next move, or when the app or the book closes. For a book kept on this
 * device, the download engine keeps it and sends it when it can (D132).
 */
export function useProgress(
  id: number,
  kept: boolean,
): {
  report: (position: Position) => void;
  /** The last position didn't reach the server. */
  failed: boolean;
} {
  const qc = useQueryClient();
  const [failed, setFailed] = useState(false);
  const pending = useRef<Position | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const sent = useRef<Promise<unknown>>(Promise.resolve());
  const finished = useRef(false);

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const body = pending.current;
    if (!body) return;
    pending.current = null;
    if (kept) {
      const { section, section_progress, finished } = body;
      return BatvisionSync.reportBook(id, section, section_progress ?? 0, finished ?? false);
    }
    // One after the other: a late answer can't put an old position back.
    sent.current = sent.current
      .then(() => call(api().PUT("/api/books/{id}/progress", { params: { path: { id } }, body })))
      .then(() => setFailed(false))
      .catch(() => {
        pending.current ??= body;
        setFailed(true);
      });
  }, [id, kept]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (state) => {
      if (state !== "active") flush();
    });
    return () => {
      sub.remove();
      flush();
      const sending = kept ? BatvisionSync.refreshBook(id).catch(() => {}) : sent.current;
      void sending.then(() => {
        invalidateBooks(qc);
        // The next volume to keep may have changed: fetched now, not at the next sync (D133).
        if (finished.current && !IS_TV) BatvisionSync.syncNow();
      });
    };
  }, [flush, id, kept, qc]);

  const report = useCallback(
    (position: Position) => {
      pending.current = position;
      if (position.finished) finished.current = true;
      clearTimeout(timer.current);
      if (position.finished) flush();
      else timer.current = setTimeout(flush, DELAY_MS);
    },
    [flush],
  );
  return { report, failed };
}
