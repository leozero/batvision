import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Search as SearchIcon, SearchX } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ShelfCard } from "../components/books";
import { PosterCard, PosterGrid } from "../components/media";
import { EmptyState, LoadError, Page, Spinner } from "../components/ui";
import { libraryKindsQuery, searchQuery } from "../lib/queries";

export function SearchPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { q = "" } = useSearch({ strict: false }) as { q?: string };
  const [text, setText] = useState(q);
  const [debounced, setDebounced] = useState(q);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebounced(text);
      void navigate({ to: "/search", search: text ? { q: text } : {}, replace: true });
    }, 250);
    return () => clearTimeout(timer);
  }, [text, navigate]);

  const { data, isFetching, isError, refetch } = useQuery(searchQuery(debounced));
  const { data: libraries } = useQuery(libraryKindsQuery);
  const hasBooks = libraries?.some((l) => l.kind === "books");
  const searching = debounced.trim().length >= 2;
  // A failed search says so: not the answer to the previous one, nor "no results".
  const failed = searching && isError;
  const total = (data?.movies.length ?? 0) + (data?.series.length ?? 0) + (data?.books.length ?? 0);
  // The query keeps its last answer while the next one loads: not under an emptied field.
  const results = searching && !failed ? data : undefined;

  return (
    <Page className="mx-auto max-w-[1800px] px-4 pt-6 sm:px-10">
      <div className="relative mx-auto mb-10 max-w-2xl">
        <SearchIcon className="pointer-events-none absolute left-5 top-1/2 size-5 -translate-y-1/2 text-faint" />
        <input
          // biome-ignore lint/a11y/noAutofocus: the page exists to type a search
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={t(hasBooks ? "search.placeholderBooks" : "search.placeholder")}
          aria-label={t("nav.search")}
          className="h-14 w-full rounded-full border border-line bg-surface-2 pl-14 pr-12 text-lg outline-none transition focus:border-accent/60 focus:ring-4 focus:ring-accent/15"
        />
        {isFetching ? (
          <Spinner className="absolute right-5 top-1/2 size-5 -translate-y-1/2 text-accent" />
        ) : null}
      </div>

      {failed ? <LoadError onRetry={refetch} /> : null}

      {results && total === 0 ? (
        <EmptyState
          icon={<SearchX className="size-8" />}
          title={t("search.noResults", { query: debounced })}
        />
      ) : null}

      {results && results.movies.length > 0 ? (
        <section className="mb-12">
          <h2 className="mb-4 text-lg font-semibold">{t("nav.movies")}</h2>
          <PosterGrid>
            {results.movies.map((movie, i) => (
              <PosterCard key={movie.id} item={movie} kind="movie" index={i} />
            ))}
          </PosterGrid>
        </section>
      ) : null}
      {results && results.series.length > 0 ? (
        <section className="mb-12">
          <h2 className="mb-4 text-lg font-semibold">{t("nav.series")}</h2>
          <PosterGrid>
            {results.series.map((series, i) => (
              <PosterCard key={series.id} item={series} kind="series" index={i} />
            ))}
          </PosterGrid>
        </section>
      ) : null}
      {results && results.books.length > 0 ? (
        <section>
          <h2 className="mb-4 text-lg font-semibold">{t("nav.books")}</h2>
          <PosterGrid>
            {results.books.map((item, i) => (
              <ShelfCard key={`${item.kind}-${item.id}`} item={item} index={i} />
            ))}
          </PosterGrid>
        </section>
      ) : null}
    </Page>
  );
}
