import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { api, call, type Schemas } from "../lib/api";
import { invalidateBooks } from "../lib/queries";
import { showToast } from "../lib/toast";

type Position = Schemas["BookProgressRequest"];

/** Pages turned in a row are saved once, when they stop. */
const DELAY_MS = 800;

/**
 * Saves the position in a book. Only called when the reader moves: a book left open on one
 * device never overwrites what was read since on another.
 */
export function useProgress(id: number): (position: Position) => void {
  const qc = useQueryClient();
  const { t } = useTranslation();
  const pending = useRef<Position | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const sent = useRef<Promise<unknown>>(Promise.resolve());

  const flush = useCallback(() => {
    clearTimeout(timer.current);
    const body = pending.current;
    if (!body) return;
    pending.current = null;
    // One after the other: a late answer can't put an old position back. `keepalive` lets
    // the last one through when the page closes.
    sent.current = sent.current
      .then(() =>
        call(
          api.PUT("/api/books/{id}/progress", { params: { path: { id } }, body, keepalive: true }),
        ),
      )
      .catch(() => showToast(t("reader.notSaved")));
  }, [id, t]);

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", flush);
      flush();
      void sent.current.then(() => invalidateBooks(qc));
    };
  }, [flush, qc]);

  return useCallback(
    (position: Position) => {
      pending.current = position;
      clearTimeout(timer.current);
      if (position.finished) flush();
      else timer.current = setTimeout(flush, DELAY_MS);
    },
    [flush],
  );
}
