import { volumeLabel } from "@batvision/core/books";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { BookOpen, Eye, EyeOff } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Cover, ProblemNote, ShelfCard, VolumeCard } from "../components/books";
import { LoadMore, PosterGrid } from "../components/media";
import {
  Button,
  buttonClass,
  EmptyState,
  LoadError,
  Page,
  ProgressBar,
  Skeleton,
} from "../components/ui";
import { formatBytes } from "../lib/bytes";
import { bookQuery, bookSeriesQuery, booksQuery, useSetRead } from "../lib/queries";
import { BrowseHeader, GridSkeleton, useSort, useWatchedFilter } from "./BrowsePages";

const SORTS = ["added", "title"] as const;

/** Series and lone books (D130). */
export function BooksPage() {
  const { t } = useTranslation();
  const [sorting, setSorting] = useSort("bv.sort.books");
  const [filter, setFilter] = useWatchedFilter("bv.filter.books");
  const sort = sorting.sort === "title" ? "title" : "added";
  const query = useInfiniteQuery(booksQuery(sort, sorting.direction, filter));
  const items = query.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Page className="mx-auto max-w-[1800px] px-4 pt-6 sm:px-10">
      <BrowseHeader
        title={t("nav.books")}
        sorts={SORTS}
        labels="books.filter"
        total={query.data?.pages[0]?.total}
        sorting={{ sort, direction: sorting.direction }}
        onSort={setSorting}
        filter={filter}
        onFilter={setFilter}
      />
      {query.isPending ? (
        <GridSkeleton />
      ) : !query.data ? (
        <LoadError onRetry={query.refetch} />
      ) : items.length === 0 ? (
        <EmptyState
          icon={<BookOpen className="size-8" />}
          title={t(
            filter === "unwatched"
              ? "books.noneUnread"
              : filter === "watched"
                ? "books.noneRead"
                : "books.none",
          )}
        />
      ) : (
        <PosterGrid>
          {items.map((item, i) => (
            <ShelfCard key={`${item.kind}-${item.id}`} item={item} index={i % 60} />
          ))}
        </PosterGrid>
      )}
      <LoadMore query={query} />
    </Page>
  );
}

function Header({
  cover,
  title,
  facts,
  summary,
  actions,
}: {
  cover: string;
  title: string;
  facts: (string | null | undefined)[];
  summary?: string | null;
  actions: ReactNode;
}) {
  return (
    <div className="mb-10 flex flex-col gap-6 sm:flex-row sm:gap-10">
      <Cover src={cover} title={title} className="w-40 shrink-0 self-start sm:w-56" />
      <div className="min-w-0 flex-1 sm:pt-2">
        <h1 className="text-3xl font-black tracking-tight sm:text-5xl">{title}</h1>
        <p className="mt-3 text-sm text-muted">{facts.filter(Boolean).join(" · ")}</p>
        {summary ? <p className="mt-4 max-w-2xl text-fg/80">{summary}</p> : null}
        <div className="mt-6 flex flex-wrap items-center gap-3">{actions}</div>
      </div>
    </div>
  );
}

function HeaderSkeleton() {
  return (
    <Page className="mx-auto max-w-[1800px] px-4 pt-6 sm:px-10">
      <div className="flex gap-10">
        <Skeleton className="aspect-[2/3] w-40 sm:w-56" />
        <Skeleton className="mt-2 h-10 w-72" />
      </div>
    </Page>
  );
}

export function BookSeriesPage() {
  const { t } = useTranslation();
  const { id } = useParams({ strict: false }) as { id: string };
  const { data: series, isPending, refetch } = useQuery(bookSeriesQuery(Number(id)));
  const setRead = useSetRead();
  if (isPending) return <HeaderSkeleton />;
  const first = series?.books[0];
  if (!series || !first) {
    return (
      <Page className="px-4 pt-10">
        <LoadError onRetry={refetch} />
      </Page>
    );
  }
  const next = series.books.find((b) => b.id === series.next_id) ?? first;
  const allRead = series.books.every((b) => b.read);
  const Icon = allRead ? EyeOff : Eye;
  return (
    <Page className="mx-auto max-w-[1800px] px-4 pt-6 sm:px-10">
      <Header
        cover={first.cover_url}
        title={series.title}
        facts={[series.author, t("books.count", { count: series.books.length })]}
        summary={series.summary}
        actions={
          <>
            <Link
              to="/read/$id"
              params={{ id: String(next.id) }}
              className={buttonClass({ variant: "primary", size: "lg" })}
            >
              <BookOpen className="size-5" />
              {next.progress > 0
                ? t("books.resume")
                : next.number !== null && next.number !== undefined
                  ? t("books.readVolume", { number: next.number })
                  : t("books.read")}
            </Link>
            <Button
              size="lg"
              variant="ghost"
              loading={setRead.isPending}
              onClick={() => setRead.mutate({ kind: "series", id: series.id, read: !allRead })}
            >
              <Icon className="size-5" />
              {t(allRead ? "books.markUnread" : "books.markAllRead")}
            </Button>
          </>
        }
      />
      <PosterGrid>
        {series.books.map((book, i) => (
          <VolumeCard key={book.id} book={book} index={i} />
        ))}
      </PosterGrid>
    </Page>
  );
}

export function BookPage() {
  const { t, i18n } = useTranslation();
  const { id } = useParams({ strict: false }) as { id: string };
  const { data: book, isPending, refetch } = useQuery(bookQuery(Number(id)));
  const setRead = useSetRead();
  if (isPending) return <HeaderSkeleton />;
  if (!book) {
    return (
      <Page className="px-4 pt-10">
        <LoadError onRetry={refetch} />
      </Page>
    );
  }
  const Icon = book.read ? EyeOff : Eye;
  return (
    <Page className="mx-auto max-w-[1800px] px-4 pt-6 sm:px-10">
      <Header
        cover={book.cover_url}
        title={book.title}
        facts={[
          book.subtitle,
          volumeLabel(t, book.number),
          book.author,
          book.year ? String(book.year) : null,
          book.page_count ? t("books.pages", { count: book.page_count }) : null,
          `${book.format.toUpperCase()} (${formatBytes(book.size_bytes, i18n.language)})`,
        ]}
        summary={book.summary}
        actions={
          book.problem ? (
            <ProblemNote problem={book.problem} />
          ) : (
            <>
              <Link
                to="/read/$id"
                params={{ id }}
                className={buttonClass({ variant: "primary", size: "lg" })}
              >
                <BookOpen className="size-5" />
                {t(book.progress > 0 ? "books.resume" : "books.read")}
              </Link>
              <Button
                size="lg"
                variant="ghost"
                loading={setRead.isPending}
                onClick={() => setRead.mutate({ kind: "book", id: book.id, read: !book.read })}
              >
                <Icon className="size-5" />
                {t(book.read ? "books.markUnread" : "books.markRead")}
              </Button>
              {book.progress > 0 ? (
                <ProgressBar value={book.progress} className="w-full max-w-sm basis-full" />
              ) : null}
            </>
          )
        }
      />
    </Page>
  );
}
