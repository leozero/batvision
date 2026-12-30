import {
  type SortDirection,
  type SortOrder,
  type WatchedFilter,
  watchedParam,
} from "@batvision/core/sort";
import {
  infiniteQueryOptions,
  keepPreviousData,
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { ApiError, api, call, type Schemas } from "./api";

export type User = Schemas["User"];
export type { SortDirection, SortOrder };

/** The signed-in user, or `null` when signed out. */
export const meQuery = queryOptions({
  queryKey: ["me"],
  queryFn: async (): Promise<User | null> => {
    try {
      return await call(api.GET("/api/me"));
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return null;
      throw e;
    }
  },
  staleTime: 60_000,
});

export const setupQuery = queryOptions({
  queryKey: ["setup"],
  queryFn: () => call(api.GET("/api/setup")),
});

export const homeQuery = queryOptions({
  queryKey: ["home"],
  queryFn: () => call(api.GET("/api/home")),
});

const PAGE = 60;

export const moviesQuery = (sort: SortOrder, order: SortDirection, filter: WatchedFilter = "all") =>
  infiniteQueryOptions({
    queryKey: ["movies", sort, order, filter],
    queryFn: ({ pageParam }) =>
      call(
        api.GET("/api/movies", {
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
        api.GET("/api/series", {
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
    queryFn: () => call(api.GET("/api/movies/{id}", { params: { path: { id } } })),
  });

export const collectionsQuery = queryOptions({
  queryKey: ["collections"],
  queryFn: () => call(api.GET("/api/collections")),
});

export const collectionQuery = (id: number) =>
  queryOptions({
    queryKey: ["collection", id],
    queryFn: () => call(api.GET("/api/collections/{id}", { params: { path: { id } } })),
  });

export const seriesQuery = (id: number) =>
  queryOptions({
    queryKey: ["series-detail", id],
    queryFn: () => call(api.GET("/api/series/{id}", { params: { path: { id } } })),
  });

export const seasonQuery = (id: number, season: number) =>
  queryOptions({
    queryKey: ["season", id, season],
    queryFn: () =>
      call(api.GET("/api/series/{id}/seasons/{season}", { params: { path: { id, season } } })),
  });

export const episodeQuery = (id: number) =>
  queryOptions({
    queryKey: ["episode", id],
    queryFn: () => call(api.GET("/api/episodes/{id}", { params: { path: { id } } })),
  });

/** What each library holds: the books page only shows once there are some. */
export const libraryKindsQuery = queryOptions({
  queryKey: ["libraries"],
  queryFn: () => call(api.GET("/api/libraries")),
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
        api.GET("/api/books", {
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
    queryFn: () => call(api.GET("/api/books/series/{id}", { params: { path: { id } } })),
  });

export const bookQuery = (id: number) =>
  queryOptions({
    queryKey: ["book", id],
    queryFn: () => call(api.GET("/api/books/{id}", { params: { path: { id } } })),
  });

/**
 * A book opened in the reader. Asked again each time it opens (the position may have moved
 * on another device), never while it's open: the pages would load again.
 */
/** A comic's panels, and the voice (D134). Its address expires like the pages'. */
export const narrationQuery = (id: number) =>
  queryOptions({
    queryKey: ["narration", id],
    queryFn: () => call(api.GET("/api/books/{id}/narration", { params: { path: { id } } })),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

export const openBookQuery = (id: number) =>
  queryOptions({
    queryKey: ["open-book", id],
    queryFn: () => call(api.GET("/api/books/{id}/open", { params: { path: { id } } })),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

export const searchQuery = (q: string) =>
  queryOptions({
    queryKey: ["search", q],
    queryFn: () => call(api.GET("/api/search", { params: { query: { q } } })),
    enabled: q.trim().length >= 2,
    placeholderData: keepPreviousData,
  });

export const watchlistQuery = queryOptions({
  queryKey: ["watchlist"],
  queryFn: () => call(api.GET("/api/watchlist")),
});

export const preferencesQuery = queryOptions({
  queryKey: ["preferences"],
  queryFn: () => call(api.GET("/api/me/preferences")),
});

export const devicesQuery = queryOptions({
  queryKey: ["devices"],
  queryFn: () => call(api.GET("/api/me/devices")),
});

// Admin
export const usersQuery = queryOptions({
  queryKey: ["admin", "users"],
  queryFn: () => call(api.GET("/api/admin/users")),
});
export const invitationsQuery = queryOptions({
  queryKey: ["admin", "invitations"],
  queryFn: () => call(api.GET("/api/admin/invitations")),
});
export const librariesQuery = queryOptions({
  queryKey: ["admin", "libraries"],
  queryFn: () => call(api.GET("/api/admin/libraries")),
});
export const scansQuery = queryOptions({
  queryKey: ["admin", "scans"],
  queryFn: () => call(api.GET("/api/admin/scans")),
  refetchInterval: (q) => (q.state.data?.some((s) => s.running) ? 1500 : false),
});
export const systemQuery = queryOptions({
  queryKey: ["admin", "system"],
  queryFn: () => call(api.GET("/api/system/info")),
});

/** Marks a movie, episode, season or series (un)watched and refreshes what shows it. */
export function useSetPlayed() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { kind: Schemas["MarkableKind"]; id: number; played: boolean }) =>
      call(
        api.PUT("/api/played/{kind}/{id}", {
          params: { path: { kind: v.kind, id: v.id } },
          body: { played: v.played },
        }),
      ),
    onSuccess: () => invalidateLibrary(qc),
  });
}

/** Marks a book, or every book of a series, as (un)read. */
export function useSetRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { kind: "book" | "series"; id: number; read: boolean }) => {
      const init = { params: { path: { id: v.id } }, body: { read: v.read } };
      return call<unknown>(
        v.kind === "book"
          ? api.PUT("/api/books/{id}/read", init)
          : api.PUT("/api/books/series/{id}/read", init),
      );
    },
    onSuccess: () => invalidateBooks(qc),
  });
}

/** What shows a book's progress. */
export function invalidateBooks(qc: ReturnType<typeof useQueryClient>) {
  for (const key of ["books", "book", "book-series", "home", "search"]) {
    qc.invalidateQueries({ queryKey: [key] });
  }
}

export function invalidateLibrary(qc: ReturnType<typeof useQueryClient>) {
  // The watchlist and downloads too: a watched movie leaves both.
  for (const key of [
    "home",
    "movies",
    "series",
    "movie",
    "collection",
    "series-detail",
    "season",
    "episode",
    "watchlist",
    "search",
    "downloads",
    "libraries",
    "books",
    "book",
    "book-series",
  ]) {
    qc.invalidateQueries({ queryKey: [key] });
  }
}

// Downloads
export const downloadsQuery = queryOptions({
  queryKey: ["downloads"],
  queryFn: () => call(api.GET("/api/downloads/overview")),
  refetchInterval: (q) =>
    q.state.data?.devices.some((d) =>
      d.items.some((i) => i.status === "queued" || i.status === "encoding"),
    )
      ? 4000
      : false,
});

/** Timeline thumbnails across the library (D99): followed while a batch runs. */
export const trickplayAdminQuery = queryOptions({
  queryKey: ["admin", "trickplay"],
  queryFn: () => call(api.GET("/api/admin/trickplay")),
  refetchInterval: (q) => (q.state.data?.waiting || q.state.data?.current ? 3000 : false),
});

/** Comics read aloud (D134): followed while the queue isn't empty. */
export const narrationAdminQuery = queryOptions({
  queryKey: ["admin", "narration"],
  queryFn: () => call(api.GET("/api/admin/narration")),
  refetchInterval: (q) => (q.state.data?.waiting || q.state.data?.current ? 3000 : false),
});

export const encodesQuery = queryOptions({
  queryKey: ["admin", "encodes"],
  queryFn: () => call(api.GET("/api/admin/encodes")),
  refetchInterval: (q) =>
    q.state.data?.variants.some((v) => v.status === "queued" || v.status === "encoding")
      ? 3000
      : false,
});

declare module "@tanstack/react-query" {
  interface Register {
    mutationMeta: {
      /** The page shows this mutation's error itself: no toast. */
      inlineError?: boolean;
    };
  }
}
