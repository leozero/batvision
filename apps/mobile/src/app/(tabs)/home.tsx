import { useQuery } from "@tanstack/react-query";
import { Link } from "expo-router";
import { useTranslation } from "react-i18next";
import {
  FlatList,
  Platform,
  RefreshControl,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { Pressable } from "../../components/Pressable";
import { TvHome } from "../../components/tv/TvHome";
import { UpdateBanner } from "../../components/UpdateBanner";
import { EmptyState, Loading, Poster, type PosterBadges, Screen } from "../../components/ui";
import { VersionBanner } from "../../components/VersionBanner";
import { HeaderButtons } from "../../components/Watchlist";
import { imageUrl, type Schemas } from "../../lib/api";
import { readingCard, shelfCard } from "../../lib/books";
import { setMovieList } from "../../lib/browse";
import { rowPosterWidth } from "../../lib/layout";
import { homeQuery } from "../../lib/queries";
import { IS_TV, TV_EDGE, tvGap, tvTail } from "../../lib/tv";

type Card = {
  key: string;
  href: string;
  title: string;
  subtitle?: string | null;
  poster?: string | null;
  progress?: number;
  badges?: PosterBadges;
};

function Row({
  title,
  items,
  action,
  first,
}: {
  title: string;
  items: Card[];
  /** The first row shown: on a TV, the remote starts on its first poster. */
  first?: boolean;
  /** A link next to the title ("See all"). */
  action?: { label: string; href: string; testID?: string };
}) {
  const { width } = useWindowDimensions();
  if (items.length === 0) return null;
  const posterWidth = rowPosterWidth(width);
  return (
    <View className="gap-3">
      <View className="flex-row items-baseline justify-between px-4">
        <Text className="text-lg font-semibold text-fg">{title}</Text>
        {action ? (
          <Link href={action.href as never} asChild>
            <Pressable testID={action.testID} hitSlop={8}>
              <Text className="text-sm text-accent">{action.label}</Text>
            </Pressable>
          </Link>
        ) : null}
      </View>
      <FlatList
        horizontal
        data={items}
        keyExtractor={(i) => i.key}
        showsHorizontalScrollIndicator={false}
        // Room for the ring around the poster the remote is on (D112).
        contentContainerClassName={`gap-3 px-4 ${IS_TV ? "py-4" : ""}`}
        renderItem={({ item, index }) => (
          <Link href={item.href as never} asChild>
            <Pressable
              style={{ width: posterWidth }}
              className="active:opacity-70"
              ringOnChild
              hasTVPreferredFocus={first && index === 0}
              onPressIn={() =>
                setMovieList(
                  items.flatMap((i) => (i.badges?.kind === "movie" ? [i.badges.id] : [])),
                )
              }
            >
              <Poster uri={item.poster} progress={item.progress} badges={item.badges} />
              <Text numberOfLines={1} className={`${tvGap("mt-2")} text-sm font-medium text-fg`}>
                {item.title}
              </Text>
              {item.subtitle ? (
                <Text numberOfLines={1} className="text-xs text-faint">
                  {item.subtitle}
                </Text>
              ) : null}
            </Pressable>
          </Link>
        )}
      />
    </View>
  );
}

function homeCard(item: Schemas["HomeItem"]): Card {
  const episode = item.kind === "episode";
  return {
    key: `${item.kind}-${item.id}`,
    href: episode ? `/series/${item.series_id}` : `/movie/${item.id}`,
    title: item.title,
    subtitle: item.subtitle,
    poster: imageUrl(item.poster_path, "w342"),
    progress: item.duration_ms ? item.position_ms / item.duration_ms : undefined,
  };
}

/** Home on a TV: its own layout (D128). */
export default function HomeScreen() {
  return IS_TV ? <TvHome /> : <PhoneHome />;
}

function PhoneHome() {
  const { t } = useTranslation();
  const home = useQuery(homeQuery);
  if (home.isPending) return <Loading />;
  const data = home.data;
  const empty =
    data &&
    !data.continue_watching.length &&
    !data.next_up.length &&
    !data.recent_movies.length &&
    !data.recent_series.length &&
    !data.continue_reading.length &&
    !data.recent_books.length;
  // The row the remote starts in, on a TV: the first one shown.
  const firstRow = (
    [
      ["continue", data?.continue_watching],
      ["next", data?.next_up],
      ["movies", data?.recent_movies],
      ["top", data?.top_rated_movies],
      ["series", data?.recent_series],
    ] as const
  ).find(([, items]) => items?.length)?.[0];
  return (
    <Screen>
      <ScrollView
        fadingEdgeLength={TV_EDGE}
        contentContainerClassName={`gap-8 ${tvTail("pb-8")}`}
        refreshControl={
          <RefreshControl refreshing={home.isRefetching} onRefresh={() => void home.refetch()} />
        }
      >
        <View className="flex-row items-center justify-between px-4 pt-4">
          <Text className="text-3xl font-bold text-accent">BatVision</Text>
          <HeaderButtons />
        </View>
        {/* iOS: TestFlight and the App Store update the app (D90). */}
        <VersionBanner />
        {Platform.OS === "android" ? <UpdateBanner /> : null}
        {empty ? <EmptyState title={t("home.emptyTitle")} /> : null}
        <Row
          title={t("home.continueWatching")}
          first={firstRow === "continue"}
          items={(data?.continue_watching ?? []).map(homeCard)}
        />
        <Row
          title={t("home.nextUp")}
          first={firstRow === "next"}
          items={(data?.next_up ?? []).map(homeCard)}
        />
        <Row
          title={t("home.continueReading")}
          items={(data?.continue_reading ?? []).map((b) => readingCard(t, b))}
        />
        <Row
          title={t("home.recentMovies")}
          first={firstRow === "movies"}
          items={(data?.recent_movies ?? []).map((m) => ({
            key: `movie-${m.id}`,
            href: `/movie/${m.id}`,
            title: m.title,
            subtitle: m.year ? String(m.year) : null,
            poster: imageUrl(m.poster_path, "w342"),
            badges: { kind: "movie", id: m.id, watched: m.played, inWatchlist: m.in_watchlist },
          }))}
        />
        <Row
          title={t("home.topRatedMovies")}
          first={firstRow === "top"}
          action={{ label: t("home.seeAll"), href: "/movies?sort=rating", testID: "top-rated-all" }}
          items={(data?.top_rated_movies ?? []).map((m) => ({
            key: `top-${m.id}`,
            href: `/movie/${m.id}`,
            title: m.title,
            subtitle: m.year ? String(m.year) : null,
            poster: imageUrl(m.poster_path, "w342"),
            badges: { kind: "movie", id: m.id, watched: m.played, inWatchlist: m.in_watchlist },
          }))}
        />
        <Row
          title={t("home.recentSeries")}
          first={firstRow === "series"}
          items={(data?.recent_series ?? []).map((s) => ({
            key: `series-${s.id}`,
            href: `/series/${s.id}`,
            title: s.title,
            subtitle: s.year ? String(s.year) : null,
            poster: imageUrl(s.poster_path, "w342"),
            badges: {
              kind: "series",
              id: s.id,
              watched: s.episode_count > 0 && s.unplayed_count === 0,
              inWatchlist: s.in_watchlist,
            },
          }))}
        />
        <Row
          title={t("home.recentBooks")}
          items={(data?.recent_books ?? []).map((b) => shelfCard(t, b))}
        />
      </ScrollView>
    </Screen>
  );
}
