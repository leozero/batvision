import type { Schemas } from "./api";

export type SagaEntry =
  | { kind: "owned"; movie: Schemas["MovieSummary"] }
  | { kind: "missing"; movie: Schemas["MissingMovie"] };

/** The library's movies with the missing ones slotted in, all in release order. */
export function sagaEntries(saga: Schemas["CollectionDetail"]): SagaEntry[] {
  // A missing movie at `position` p goes after the library's first p movies.
  const owned = saga.movies.map((movie, i) => ({ kind: "owned" as const, movie, at: i + 0.5 }));
  const missing = saga.missing.map((movie) => ({
    kind: "missing" as const,
    movie,
    at: movie.position,
  }));
  return [...missing, ...owned].sort((a, b) => a.at - b.at);
}
