import {
  directionLabelKey,
  flipDirection,
  naturalDirection,
  SORT_ORDERS,
  type SortDirection,
  type SortOrder,
  WATCHED_FILTERS,
  type WatchedFilter,
} from "@batvision/core/sort";
import { Link } from "expo-router";
import { ArrowDownWideNarrow, ArrowUpNarrowWide } from "lucide-react-native";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, RefreshControl, Text, View } from "react-native";
import type { Schemas } from "../lib/api";
import { setMovieList } from "../lib/browse";
import { useWindowGrid } from "../lib/layout";
import { ui } from "../lib/scale";
import { TV_EDGE, tvGap, tvTail } from "../lib/tv";
import { Pressable } from "./Pressable";
import { COLORS, EmptyState, Loading, Poster, type PosterBadges, Rating } from "./ui";
import { HeaderButtons } from "./Watchlist";

export type Sorting = { sort: SortOrder; direction: SortDirection };

export type CatalogItem = {
  key: string;
  href: string;
  title: string;
  year?: number | null;
  /** Instead of the year. */
  subtitle?: string | null;
  poster?: string;
  progress?: number;
  ratings?: Schemas["Rating"][];
  badges?: PosterBadges;
};

const SORT_LABEL: Record<SortOrder, string> = {
  added: "browse.sortAdded",
  title: "browse.sortTitle",
  year: "browse.sortYear",
  rating: "browse.sortRating",
};

/** A poster grid: 3 columns on a phone, more on a tablet (D72). */
export function Catalog(props: {
  title: string;
  items: CatalogItem[];
  loading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onEnd: () => void;
  sorting: Sorting;
  onSort: (sorting: Sorting) => void;
  filter: WatchedFilter;
  onFilter: (filter: WatchedFilter) => void;
  empty: string;
  header?: ReactNode;
  /** The sorts offered: all of them by default. */
  sorts?: readonly SortOrder[];
  /** The filter's words, when "watched" isn't the one: books are read. */
  words?: { filter: string; noneUnwatched: string; noneWatched: string };
}) {
  const { t } = useTranslation();
  // px-3 on each side.
  const { columns, itemWidth } = useWindowGrid(12);
  if (props.loading) return <Loading />;
  return (
    <FlatList
      fadingEdgeLength={TV_EDGE}
      key={columns}
      data={props.items}
      numColumns={columns}
      keyExtractor={(i) => i.key}
      onEndReached={props.onEnd}
      onEndReachedThreshold={0.6}
      refreshControl={<RefreshControl refreshing={props.refreshing} onRefresh={props.onRefresh} />}
      contentContainerClassName={`gap-4 px-3 ${tvTail("pb-8")}`}
      columnWrapperClassName="gap-3"
      ListHeaderComponent={
        <View className="gap-3 px-1 pt-4">
          <View className="flex-row items-center justify-between">
            <Text className="text-2xl font-bold text-fg">{props.title}</Text>
            <HeaderButtons />
          </View>
          <View className="flex-row self-start rounded-full bg-surface-2 p-1">
            {WATCHED_FILTERS.map((f) => {
              const active = f === props.filter;
              return (
                <Pressable
                  key={f}
                  testID={`watched-${f}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => props.onFilter(f)}
                  className={`rounded-full px-3 py-1.5 ${active ? "bg-accent" : ""}`}
                >
                  <Text
                    className={`text-xs font-semibold ${active ? "text-accent-ink" : "text-muted"}`}
                  >
                    {t(`${props.words?.filter ?? "browse.watched"}.${f}`)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <View className="flex-row flex-wrap gap-2">
            {(props.sorts ?? SORT_ORDERS).map((s) => {
              const active = s === props.sorting.sort;
              return (
                <Pressable
                  key={s}
                  testID={`sort-${s}`}
                  accessibilityState={{ selected: active }}
                  // A new sort starts in its natural direction (D75).
                  onPress={() => props.onSort({ sort: s, direction: naturalDirection(s) })}
                  className={`rounded-full px-3 py-1.5 ${active ? "bg-accent" : "bg-surface-2"}`}
                >
                  <Text
                    className={`text-xs font-semibold ${active ? "text-accent-ink" : "text-muted"}`}
                  >
                    {t(SORT_LABEL[s])}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Pressable
            testID="sort-direction"
            accessibilityRole="button"
            accessibilityHint={t("browse.reverse")}
            onPress={() =>
              props.onSort({ ...props.sorting, direction: flipDirection(props.sorting.direction) })
            }
            className="flex-row items-center gap-1.5 self-start rounded-full bg-surface-2 px-3 py-1.5 active:opacity-70"
          >
            {props.sorting.direction === "asc" ? (
              <ArrowUpNarrowWide color={COLORS.fg} size={ui(14)} />
            ) : (
              <ArrowDownWideNarrow color={COLORS.fg} size={ui(14)} />
            )}
            <Text className="text-xs font-semibold text-fg">
              {t(directionLabelKey(props.sorting.sort, props.sorting.direction))}
            </Text>
          </Pressable>
          {props.header}
        </View>
      }
      ListEmptyComponent={
        <EmptyState
          title={
            props.filter === "unwatched"
              ? t(props.words?.noneUnwatched ?? "browse.noneUnwatched")
              : props.filter === "watched"
                ? t(props.words?.noneWatched ?? "browse.noneWatched")
                : props.empty
          }
        />
      }
      renderItem={({ item }) => (
        <Link href={item.href as never} asChild>
          <Pressable
            style={{ width: itemWidth }}
            className="active:opacity-70"
            ringOnChild
            onPressIn={() =>
              setMovieList(
                props.items.flatMap((i) => (i.badges?.kind === "movie" ? [i.badges.id] : [])),
              )
            }
          >
            <Poster uri={item.poster} progress={item.progress} badges={item.badges} />
            <Text numberOfLines={1} className={`${tvGap("mt-1.5")} text-xs font-medium text-fg`}>
              {item.title}
            </Text>
            <View className="flex-row items-center gap-2">
              {(item.subtitle ?? item.year) ? (
                <Text numberOfLines={1} className="shrink text-xs text-faint">
                  {item.subtitle ?? item.year}
                </Text>
              ) : null}
              <Rating ratings={item.ratings} />
            </View>
          </Pressable>
        </Link>
      )}
    />
  );
}
