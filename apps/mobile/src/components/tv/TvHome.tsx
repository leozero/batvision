import { episodeCode } from "@batvision/core/format";
import { useQuery } from "@tanstack/react-query";
import { Image } from "expo-image";
import { router } from "expo-router";
import type { TFunction } from "i18next";
import { BookOpen, Film, Star } from "lucide-react-native";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { FlatList, ScrollView, Text, View } from "react-native";
import { imageUrl, type Schemas, serverUrl } from "../../lib/api";
import { bookPage, shelfCard } from "../../lib/books";
import { setMovieList } from "../../lib/browse";
import { COLORS } from "../../lib/colors";
import { homeQuery } from "../../lib/queries";
import { TV_SIZE } from "../../lib/tv";
import { takeHold, useHold } from "../../lib/tvHold";
import {
  type Featured,
  featuredFromBook,
  featuredFromHome,
  featuredFromMovie,
  featuredFromSeries,
  featuredFromShelf,
} from "../../lib/tvHome";
import { Pressable } from "../Pressable";
import { UpdateBanner } from "../UpdateBanner";
import { EmptyState, Loading } from "../ui";
import { VersionBanner } from "../VersionBanner";
import { KeyHint } from "./KeyHint";
import { TvCover } from "./TvDetail";

/** The hero's height: the rows start under it. */
const HERO = 250;
const WIDE = { width: TV_SIZE.cardWidth, height: (TV_SIZE.cardWidth * 9) / 16 };
const POSTER = { width: TV_SIZE.posterWidth, height: TV_SIZE.posterWidth * 1.5 };

/** The card under the remote: bigger, ringed, lifted (D128). */
function focusStyle(focused: boolean) {
  return focused
    ? {
        transform: [{ scale: 1.1 }],
        outlineColor: COLORS.accent,
        outlineStyle: "solid" as const,
        outlineWidth: 2,
        outlineOffset: 3,
        boxShadow: "0 14px 30px rgba(0,0,0,0.7)",
      }
    : null;
}

type Card = {
  key: string;
  featured: Featured;
  /** OK: plays or reads (resume, next up) or opens the page. */
  onPress: () => void;
  /** Holding OK: the page of something OK plays. */
  onLongPress?: () => void;
  picture: string | undefined;
  /** Over a wide picture: the title and the episode. */
  label?: string;
  sublabel?: string;
  progress?: number;
  watched?: boolean;
  testID?: string;
};

const Tile = memo(function Tile({
  card,
  wide,
  preferred,
  onFeature,
}: {
  card: Card;
  wide: boolean;
  preferred: boolean;
  onFeature: (f: Featured) => void;
}) {
  const [focused, setFocused] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const size = wide ? WIDE : POSTER;
  const Icon = card.featured.cover ? BookOpen : Film;
  return (
    <Pressable
      testID={card.testID}
      accessibilityRole="button"
      accessibilityLabel={card.featured.title}
      hasTVPreferredFocus={preferred}
      noRing
      onFocus={() => {
        setFocused(true);
        onFeature(card.featured);
      }}
      onBlur={() => setFocused(false)}
      onPress={() => (takeHold() && card.onLongPress ? card.onLongPress() : card.onPress())}
      onLongPress={card.onLongPress}
      style={[
        {
          ...size,
          borderRadius: 8,
          backgroundColor: COLORS.surface2,
          opacity: card.watched && !focused ? 0.6 : 1,
        },
        focusStyle(focused),
      ]}
    >
      <View style={{ flex: 1, borderRadius: 8, overflow: "hidden" }}>
        {card.picture && card.picture !== failed ? (
          <Image
            source={{ uri: card.picture }}
            style={{ width: "100%", height: "100%" }}
            contentFit="cover"
            transition={200}
            // A book without a cover.
            onError={() => setFailed(card.picture ?? null)}
          />
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 8 }}>
            <Icon color={COLORS.faint} size={24} />
            {wide ? null : (
              <Text
                numberOfLines={3}
                style={{
                  color: COLORS.muted,
                  fontSize: TV_SIZE.small,
                  marginTop: 6,
                  textAlign: "center",
                }}
              >
                {card.featured.title}
              </Text>
            )}
          </View>
        )}
        {card.label ? (
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              paddingHorizontal: 9,
              paddingTop: 28,
              paddingBottom: 10,
              experimental_backgroundImage:
                "linear-gradient(0deg, rgba(0,0,0,0.85) 0%, rgba(0,0,0,0) 100%)",
            }}
          >
            <Text numberOfLines={1} style={{ color: COLORS.fg, fontSize: 13, fontWeight: "800" }}>
              {card.label}
            </Text>
            {card.sublabel ? (
              <Text numberOfLines={1} style={{ color: "#dcdce3", fontSize: TV_SIZE.small }}>
                {card.sublabel}
              </Text>
            ) : null}
          </View>
        ) : null}
        {card.progress ? (
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              height: 4,
              backgroundColor: "rgba(255,255,255,0.22)",
            }}
          >
            <View
              style={{
                height: 4,
                width: `${Math.round(Math.min(1, card.progress) * 100)}%`,
                backgroundColor: COLORS.accent,
              }}
            />
          </View>
        ) : null}
      </View>
    </Pressable>
  );
});

function Row({
  title,
  cards,
  wide,
  first,
  onFeature,
}: {
  title: string;
  cards: Card[];
  wide?: boolean;
  first?: boolean;
  onFeature: (f: Featured) => void;
}) {
  if (cards.length === 0) return null;
  return (
    <View style={{ gap: 12 }}>
      <Text
        style={{
          color: COLORS.fg,
          fontSize: TV_SIZE.rowTitle,
          fontWeight: "700",
          paddingLeft: TV_SIZE.inset,
        }}
      >
        {title}
      </Text>
      <FlatList
        horizontal
        data={cards}
        keyExtractor={(c) => c.key}
        showsHorizontalScrollIndicator={false}
        // Room for the card under the remote, 10 % bigger, and its ring.
        contentContainerStyle={{
          gap: TV_SIZE.gap,
          paddingHorizontal: TV_SIZE.inset,
          paddingVertical: 12,
        }}
        renderItem={({ item, index }) => (
          <Tile
            card={item}
            wide={!!wide}
            preferred={!!first && index === 0}
            onFeature={onFeature}
          />
        )}
      />
    </View>
  );
}

/** The top of the screen: the item under the remote, its picture behind (D128). */
function Hero({ featured }: { featured: Featured | null }) {
  const { t } = useTranslation();
  if (!featured) return <View style={{ height: HERO }} />;
  const backdrop = imageUrl(featured.backdrop, "w1280");
  return (
    <View style={{ height: HERO }}>
      <View
        style={{ position: "absolute", top: 0, right: 0, width: 680, height: 390 }}
        pointerEvents="none"
      >
        {backdrop ? (
          <Image
            source={{ uri: backdrop }}
            style={{ width: "100%", height: "100%" }}
            contentFit="cover"
            transition={300}
          />
        ) : null}
        {featured.cover ? <TvCover uri={featured.cover} height={200} top={34} right={56} /> : null}
        <View
          style={{
            position: "absolute",
            inset: 0,
            experimental_backgroundImage:
              "linear-gradient(90deg, #09090c 0%, rgba(9,9,12,0.75) 25%, rgba(9,9,12,0) 60%)",
          }}
        />
        <View
          style={{
            position: "absolute",
            inset: 0,
            experimental_backgroundImage:
              "linear-gradient(0deg, #09090c 0%, #09090c 22%, rgba(9,9,12,0) 65%)",
          }}
        />
      </View>
      <View
        style={{
          position: "absolute",
          left: TV_SIZE.inset,
          top: 44,
          width: 440,
          gap: 8,
        }}
      >
        {featured.kicker ? (
          <Text
            numberOfLines={1}
            style={{
              color: COLORS.accent,
              fontSize: TV_SIZE.small,
              fontWeight: "700",
              letterSpacing: 1.6,
              textTransform: "uppercase",
            }}
          >
            {featured.kicker}
          </Text>
        ) : null}
        <Text
          testID="tv-hero-title"
          numberOfLines={1}
          adjustsFontSizeToFit
          minimumFontScale={0.6}
          style={{
            color: COLORS.fg,
            fontSize: TV_SIZE.title,
            fontWeight: "900",
            letterSpacing: -0.6,
          }}
        >
          {featured.title}
        </Text>
        {featured.meta.length || featured.rating ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            {featured.meta.length ? (
              <Text numberOfLines={1} style={{ color: "#c9c9d3", fontSize: 14, fontWeight: "500" }}>
                {featured.meta.join(" · ")}
              </Text>
            ) : null}
            {featured.rating ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Star color={COLORS.accent} fill={COLORS.accent} size={13} />
                <Text style={{ color: COLORS.accent, fontSize: 14, fontWeight: "600" }}>
                  {featured.rating}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
        {featured.overview ? (
          <Text
            numberOfLines={2}
            style={{ color: "#dcdce3", fontSize: TV_SIZE.body, lineHeight: 22 }}
          >
            {featured.overview}
          </Text>
        ) : null}
        {featured.ok ? (
          <View style={{ flexDirection: "row", gap: 16, marginTop: 4 }}>
            <KeyHint
              keyLabel="OK"
              label={t(featured.ok === "read" ? "books.read" : "tv.hintPlay")}
            />
            <KeyHint keyLabel={t("tv.hold")} label={t("tv.hintDetails")} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

function homeCard(
  item: Schemas["HomeItem"],
  section: "resume" | "next",
  t: TFunction,
  lang: string,
): Card {
  const episode = item.kind === "episode";
  const page = episode ? `/series/${item.series_id}` : `/movie/${item.id}`;
  const progress = item.duration_ms ? item.position_ms / item.duration_ms : undefined;
  return {
    key: `${section}-${item.kind}-${item.id}`,
    featured: featuredFromHome(item, section, t, lang),
    testID: `tv-${section}-${item.kind}-${item.id}`,
    // OK plays at once, from where it stopped; holding OK opens its page (D128).
    onPress: () => router.push(`/watch/${item.kind}/${item.id}`),
    onLongPress: () => router.push(page as never),
    picture: imageUrl(item.image_path ?? item.backdrop_path, "w780"),
    label: item.title,
    sublabel: episode
      ? [episodeCode(item.season_number, item.episode_number), item.subtitle]
          .filter(Boolean)
          .join(" · ")
      : undefined,
    progress: progress && progress > 0 ? progress : undefined,
  };
}

/** Home on a TV (D128): the item under the remote at the top, the rows under it. */
export function TvHome() {
  const { t, i18n } = useTranslation();
  const home = useQuery(homeQuery);
  const [featured, setFeatured] = useState<Featured | null>(null);
  useHold();
  if (home.isPending) return <Loading />;
  const data = home.data;
  const lang = i18n.language;
  const resume = (data?.continue_watching ?? []).map((i) => homeCard(i, "resume", t, lang));
  const next = (data?.next_up ?? []).map((i) => homeCard(i, "next", t, lang));
  const movieCards = (list: Schemas["MovieSummary"][] | undefined, prefix: string): Card[] =>
    (list ?? []).map((m) => ({
      key: `${prefix}-${m.id}`,
      featured: featuredFromMovie(m, lang),
      testID: `tv-${prefix}-${m.id}`,
      onPress: () => {
        setMovieList((list ?? []).map((x) => x.id));
        router.push(`/movie/${m.id}`);
      },
      picture: imageUrl(m.poster_path, "w342"),
      watched: m.played,
    }));
  const movies = movieCards(data?.recent_movies, "movie");
  const top = movieCards(data?.top_rated_movies, "top");
  const series: Card[] = (data?.recent_series ?? []).map((s) => ({
    key: `series-${s.id}`,
    featured: featuredFromSeries(s, t, lang),
    testID: `tv-series-${s.id}`,
    onPress: () => router.push(`/series/${s.id}`),
    picture: imageUrl(s.poster_path, "w342"),
    watched: s.episode_count > 0 && s.unplayed_count === 0,
  }));
  // OK opens the book where it was left; holding OK opens its page, or its series'.
  const reading: Card[] = (data?.continue_reading ?? []).map((b) => ({
    key: `reading-${b.id}`,
    featured: featuredFromBook(b, serverUrl(b.cover_url), t),
    testID: `tv-reading-${b.id}`,
    onPress: () => router.push(`/read/${b.id}`),
    onLongPress: () => router.push(bookPage(b)),
    picture: serverUrl(b.cover_url),
    progress: b.progress || undefined,
  }));
  const books: Card[] = (data?.recent_books ?? []).map((b) => {
    const { key, href, poster, badges } = shelfCard(t, b);
    return {
      key,
      featured: featuredFromShelf(b, poster, t),
      testID: `tv-${key}`,
      onPress: () => router.push(href as never),
      picture: poster,
      watched: badges.watched,
    };
  });
  const rows = [
    { id: "resume", title: t("home.continueWatching"), cards: resume, wide: true },
    { id: "next", title: t("home.nextUp"), cards: next, wide: true },
    { id: "reading", title: t("home.continueReading"), cards: reading },
    { id: "movies", title: t("home.recentMovies"), cards: movies },
    { id: "top", title: t("home.topRatedMovies"), cards: top },
    { id: "series", title: t("home.recentSeries"), cards: series },
    { id: "books", title: t("home.recentBooks"), cards: books },
  ];
  const firstRow = rows.find((r) => r.cards.length)?.id;
  // Before the remote is on anything: what the server puts forward, else the first card.
  const shown =
    featured ??
    (data?.hero
      ? featuredFromHome(data.hero, data.continue_watching.length ? "resume" : "next", t, lang)
      : null) ??
    rows.find((r) => r.cards.length)?.cards[0]?.featured ??
    null;
  return (
    <View style={{ flex: 1, backgroundColor: COLORS.bg }}>
      <Hero featured={shown} />
      <ScrollView
        style={{ flex: 1 }}
        fadingEdgeLength={{ start: 24, end: 48 }}
        contentContainerStyle={{ gap: 14, paddingBottom: 120 }}
      >
        <VersionBanner />
        <UpdateBanner />
        {rows.every((r) => !r.cards.length) ? <EmptyState title={t("home.emptyTitle")} /> : null}
        {rows.map((r) => (
          <Row
            key={r.id}
            title={r.title}
            cards={r.cards}
            wide={r.wide}
            first={r.id === firstRow}
            onFeature={setFeatured}
          />
        ))}
      </ScrollView>
    </View>
  );
}
