import { naturalDirection, type WatchedFilter } from "@batvision/core/sort";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Catalog, type Sorting } from "../../components/Catalog";
import { Screen } from "../../components/ui";
import { shelfCard } from "../../lib/books";
import { booksQuery } from "../../lib/queries";

const SORTS = ["added", "title"] as const;
const WORDS = {
  filter: "books.filter",
  noneUnwatched: "books.noneUnread",
  noneWatched: "books.noneRead",
};

/** Series and lone books (D130). */
export default function Books() {
  const { t } = useTranslation();
  const [sorting, setSorting] = useState<Sorting>({
    sort: "added",
    direction: naturalDirection("added"),
  });
  const [filter, setFilter] = useState<WatchedFilter>("all");
  const sort = sorting.sort === "title" ? "title" : "added";
  const q = useInfiniteQuery(booksQuery(sort, sorting.direction, filter));
  return (
    <Screen>
      <Catalog
        title={t("nav.books")}
        items={(q.data?.pages ?? []).flatMap((p) => p.items).map((b) => shelfCard(t, b))}
        loading={q.isPending}
        refreshing={q.isRefetching}
        onRefresh={() => void q.refetch()}
        onEnd={() => q.hasNextPage && !q.isFetchingNextPage && void q.fetchNextPage()}
        sorting={sorting}
        onSort={setSorting}
        filter={filter}
        onFilter={setFilter}
        sorts={SORTS}
        words={WORDS}
        empty={t("books.none")}
      />
    </Screen>
  );
}
