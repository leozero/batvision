import {
  type SortDirection,
  type SortOrder,
  type WatchedFilter,
  watchedParam,
} from "@batvision/core/sort";
import {
  infiniteQueryOptions,
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useState } from "react";
import { BatvisionSync } from "../../modules/batvision-sync";
import { type BookSource, localSource } from "../reader/source";
import { ApiError, api, call, type Schemas } from "./api";
import { cachePreferences } from "./prefsCache";
import { session } from "./session";

export type { SortDirection, SortOrder, WatchedFilter } from "@batvision/core/sort";

/** The signed-in user, or `null` when the token is no longer valid. */
export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async (): Promise<Schemas["User"] | null> => {
    try {
      return await call(api().GET("/api/me"));
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return null;
      throw e;
    }
  },
  staleTime: 60_000,
});

export const homeQuery = queryOptions({
  queryKey: ["home"],
  queryFn: () => call(api().GET("/api/home")),
});

const PAGE = 60;

export const moviesQuery = (sort: SortOrder, order: SortDirection, filter: WatchedFilter = "all") =>
  infiniteQueryOptions({
    queryKey: ["movies", sort, order, filter],
    queryFn: ({ pageParam }) =>
      call(
        api().GET("/api/movies", {
          params: {
            query: { sort, order, watched: watchedParam(filter), limit: PAGE, offset: pageParam },
          },
        }),
      ),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.items.length, 0);
      return loaded < last.total ? loaded : undefined;
    },
  });

export const seriesListQuery = (
  sort: SortOrder,
  order: SortDirection,
  filter: WatchedFilter = "all",
) =>
  infiniteQueryOptions({
    queryKey: ["series", sort, order, filter],
    queryFn: ({ pageParam }) =>
      call(
        api().GET("/api/series", {
          params: {
            query: { sort, order, watched: watchedParam(filter), limit: PAGE, offset: pageParam },
          },
        }),
      ),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.items.length, 0);
      return loaded < last.total ? loaded : undefined;
    },
  });

export const movieQuery = (id: number) =>
  queryOptions({
    queryKey: ["movie", id],
    queryFn: () => call(api().GET("/api/movies/{id}", { params: { path: { id } } })),
  });

export const collectionQuery = (id: number) =>
  queryOptions({
    queryKey: ["collection", id],
    queryFn: () => call(api().GET("/api/collections/{id}", { params: { path: { id } } })),
  });

export const seriesQuery = (id: number) =>
  queryOptions({
    queryKey: ["series-detail", id],
    queryFn: () => call(api().GET("/api/series/{id}", { params: { path: { id } } })),
  });

export const seasonQuery = (id: number, season: number) =>
  queryOptions({
    queryKey: ["season", id, season],
    queryFn: () =>
      call(api().GET("/api/series/{id}/seasons/{season}", { params: { path: { id, season } } })),
  });

export const episodeQuery = (id: number) =>
  queryOptions({
    queryKey: ["episode", id],
    queryFn: () => call(api().GET("/api/episodes/{id}", { params: { path: { id } } })),
  });

/** The kinds of libraries the server has: books only show when there's one for them. */
export const librariesQuery = queryOptions({
  queryKey: ["libraries"],
  queryFn: () => call(api().GET("/api/libraries")),
  staleTime: 5 * 60_000,
});

export const booksQuery = (
  sort: "added" | "title",
  order: SortDirection,
  filter: WatchedFilter = "all",
) =>
  infiniteQueryOptions({
    queryKey: ["books", sort, order, filter],
    queryFn: ({ pageParam }) =>
      call(
        api().GET("/api/books", {
          params: {
            query: { sort, order, read: watchedParam(filter), limit: PAGE, offset: pageParam },
          },
        }),
      ),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => {
      const loaded = pages.reduce((n, p) => n + p.items.length, 0);
      return loaded < last.total ? loaded : undefined;
    },
  });

export const bookSeriesQuery = (id: number) =>
  queryOptions({
    queryKey: ["book-series", id],
    queryFn: () => call(api().GET("/api/books/series/{id}", { params: { path: { id } } })),
  });

export const bookQuery = (id: number) =>
  queryOptions({
    queryKey: ["book", id],
    queryFn: () => call(api().GET("/api/books/{id}", { params: { path: { id } } })),
  });

/**
 * A book opened in the reader. Asked again each time it opens (the position may have moved
 * on another device), never while it's open: the pages would load again.
 */
export const openBookQuery = (id: number) =>
  queryOptions({
    queryKey: ["open-book", id],
    queryFn: async (): Promise<BookSource> =>
      (await localSource(id)) ?? {
        open: await call(api().GET("/api/books/{id}/open", { params: { path: { id } } })),
        local: null,
      },
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnReconnect: false,
  });

/** A comic's panels, and the voice (D134). Its address expires like the pages'. */
export const narrationQuery = (id: number) =>
  queryOptions({
    queryKey: ["narration", id],
    queryFn: () => call(api().GET("/api/books/{id}/narration", { params: { path: { id } } })),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnReconnect: false,
  });

/** What shows a book's progress. */
export function invalidateBooks(qc: ReturnType<typeof useQueryClient>) {
  for (const key of ["books", "book", "book-series", "home"])
    void qc.invalidateQueries({ queryKey: [key] });
}

export function useSetRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { kind: "book" | "series"; id: number; read: boolean }) => {
      const init = { params: { path: { id: v.id } }, body: { read: v.read } };
      return call<unknown>(
        v.kind === "book"
          ? api().PUT("/api/books/{id}/read", init)
          : api().PUT("/api/books/series/{id}/read", init),
      );
    },
    onSuccess: () => {
      invalidateBooks(qc);
      // The next volumes to keep on this device are others now (D133).
      BatvisionSync.syncNow();
    },
  });
}

export const searchQuery = (q: string) =>
  queryOptions({
    queryKey: ["search", q],
    queryFn: () => call(api().GET("/api/search", { params: { query: { q } } })),
    enabled: q.trim().length > 0,
  });

export const watchlistQuery = queryOptions({
  queryKey: ["watchlist"],
  queryFn: () => call(api().GET("/api/watchlist")),
});

export const preferencesQuery = queryOptions({
  queryKey: ["preferences"],
  queryFn: async () => {
    const prefs = await call(api().GET("/api/me/preferences"));
    cachePreferences(prefs);
    return prefs;
  },
});

export const downloadsQuery = queryOptions({
  queryKey: ["downloads"],
  queryFn: () => call(api().GET("/api/downloads/overview")),
});

/** Changes made here reach the engine at its next run: run it now. */
function useDownloadsChange() {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: downloadsQuery.queryKey });
    BatvisionSync.syncNow();
  };
}

export function useSaveSettings(deviceId: number) {
  const changed = useDownloadsChange();
  return useMutation({
    mutationFn: (settings: Schemas["DeviceSettings"]) =>
      call(
        api().PUT("/api/downloads/devices/{id}/settings", {
          params: { path: { id: deviceId } },
          body: settings,
        }),
      ),
    onSuccess: changed,
  });
}

export function useManualDownload() {
  const changed = useDownloadsChange();
  return useMutation({
    mutationFn: (body: Schemas["ManualRequest"]) =>
      call(api().POST("/api/downloads/manual", { body })),
    onSuccess: changed,
  });
}

/** Asks for books on this very device (D132); `asked`: those it was just asked for. */
export function useKeepBook() {
  const download = useManualDownload();
  const [asked, setAsked] = useState<number[]>([]);
  return {
    keep(id: number) {
      const deviceId = session().deviceId;
      if (deviceId == null) return;
      download.mutate(
        { device_id: deviceId, kind: "book", id },
        { onSuccess: () => setAsked((ids) => [...ids, id]) },
      );
    },
    asked,
    isPending: download.isPending,
    error: download.error,
  };
}

export function useSubscribe() {
  const changed = useDownloadsChange();
  return useMutation({
    mutationFn: (body: Schemas["SubscribeRequest"]) =>
      call(api().POST("/api/downloads/subscriptions", { body })),
    onSuccess: changed,
  });
}

/** Keeps the next volumes of a series on this very device (D133). */
export function useKeepVolumes() {
  const changed = useDownloadsChange();
  return useMutation({
    mutationFn: (body: Schemas["SubscribeBooksRequest"]) =>
      call(api().POST("/api/downloads/book-subscriptions", { body })),
    onSuccess: changed,
  });
}

export function useSetPlayed() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      kind,
      id,
      played,
    }: {
      kind: Schemas["MarkableKind"];
      id: number;
      played: boolean;
    }) =>
      call(
        api().PUT("/api/played/{kind}/{id}", { params: { path: { kind, id } }, body: { played } }),
      ),
    onSuccess: () => void qc.invalidateQueries(),
  });
}

/** Adds or removes a movie or series; the engine picks the change up now (D73). */
export function useWatchlist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: {
      kind: "movie" | "series";
      id: number;
      add: boolean;
      audioLanguage?: string | null;
    }) => {
      if (v.kind === "series") {
        const params = { params: { path: { series_id: v.id } } };
        return call(
          v.add
            ? api().PUT("/api/watchlist/series/{series_id}", params)
            : api().DELETE("/api/watchlist/series/{series_id}", params),
        );
      }
      const params = { params: { path: { movie_id: v.id } } };
      return call(
        v.add
          ? api().PUT("/api/watchlist/{movie_id}", {
              ...params,
              body: { audio_language: v.audioLanguage ?? null },
            })
          : api().DELETE("/api/watchlist/{movie_id}", params),
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries();
      BatvisionSync.syncNow();
    },
  });
}

export function useSavePreferences() {
  const qc = useQueryClient();
  const mutationKey = ["save-preferences"];
  return useMutation({
    mutationKey,
    mutationFn: (body: Schemas["PreferencesUpdate"]) =>
      call(api().PUT("/api/me/preferences", { body })),
    // Shown at once; the server's answer replaces it.
    onMutate: (body) => {
      qc.setQueryData(preferencesQuery.queryKey, (old) =>
        old
          ? {
              ...old,
              spoken_languages: body.spoken_languages ?? old.spoken_languages,
              prefer_dub: body.prefer_dub ?? old.prefer_dub,
              subtitle_mode: body.subtitle_mode,
              watchlist_episodes: body.watchlist_episodes ?? old.watchlist_episodes,
            }
          : old,
      );
    },
    onSuccess: (prefs) => {
      // Only the last change's answer: an earlier one would undo what was shown since.
      if (qc.isMutating({ mutationKey }) <= 1) {
        qc.setQueryData(preferencesQuery.queryKey, prefs);
        cachePreferences(prefs);
      }
      BatvisionSync.syncNow();
    },
    onError: () => qc.invalidateQueries({ queryKey: preferencesQuery.queryKey }),
  });
}
