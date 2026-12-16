import { formatRuntime } from "@batvision/core/format";
import { useQuery } from "@tanstack/react-query";
import { Image } from "expo-image";
import { router } from "expo-router";
import { Check, Film, Layers, Play, RotateCcw } from "lucide-react-native";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View } from "react-native";
import { imageUrl, type Schemas } from "../../lib/api";
import { setMovieList } from "../../lib/browse";
import { COLORS } from "../../lib/colors";
import { collectionQuery, useSetPlayed } from "../../lib/queries";
import { sagaEntries } from "../../lib/saga";
import { Pressable } from "../Pressable";
import { Button } from "../ui";
import { MovieWatchlistButton } from "../Watchlist";
import { TvDetailHero, TvMeta, TvProgress, TvRating, TvSection } from "./TvDetail";

const POSTER = { width: 100, height: 150 };

function SagaPoster({
  movie,
  current,
  ids,
}: {
  movie: Schemas["MovieSummary"];
  current: boolean;
  ids: number[];
}) {
  const [focused, setFocused] = useState(false);
  const uri = imageUrl(movie.poster_path, "w342");
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={movie.title}
      noRing
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPress={() => {
        if (current) return;
        setMovieList(ids);
        router.replace(`/movie/${movie.id}`);
      }}
      style={{
        ...POSTER,
        borderRadius: 8,
        backgroundColor: COLORS.surface2,
        borderWidth: current ? 2 : 0,
        borderColor: "rgba(244,244,246,0.5)",
        ...(focused
          ? {
              transform: [{ scale: 1.1 }],
              outlineColor: COLORS.accent,
              outlineStyle: "solid" as const,
              outlineWidth: 2,
              outlineOffset: 3,
            }
          : null),
      }}
    >
      <View style={{ flex: 1, borderRadius: 7, overflow: "hidden" }}>
        {uri ? (
          <Image source={{ uri }} style={{ width: "100%", height: "100%" }} contentFit="cover" />
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 6 }}>
            <Film color={COLORS.faint} size={22} />
            <Text
              numberOfLines={3}
              style={{ color: COLORS.muted, fontSize: 12, textAlign: "center" }}
            >
              {movie.title}
            </Text>
          </View>
        )}
      </View>
    </Pressable>
  );
}

/** A saga's movies under the page, the missing ones greyed and out of reach (D101). */
function Saga({ id, movieId }: { id: number; movieId: number }) {
  const { t } = useTranslation();
  const saga = useQuery(collectionQuery(id));
  if (!saga.data) return null;
  const entries = sagaEntries(saga.data);
  const ids = saga.data.movies.map((m) => m.id);
  const total = saga.data.total_count ?? entries.length;
  return (
    <TvSection
      title={`${saga.data.name} · ${t("saga.owned", { count: saga.data.movies.length, total })}`}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: 14, paddingHorizontal: 48, paddingVertical: 10 }}
      >
        {entries.map((e) =>
          e.kind === "owned" ? (
            <SagaPoster
              key={`m${e.movie.id}`}
              movie={e.movie}
              current={e.movie.id === movieId}
              ids={ids}
            />
          ) : (
            <View
              key={`t${e.movie.tmdb_id}`}
              style={{
                ...POSTER,
                borderRadius: 8,
                backgroundColor: COLORS.surface2,
                opacity: 0.5,
                justifyContent: "flex-end",
                padding: 8,
              }}
            >
              <Text
                numberOfLines={2}
                style={{ color: COLORS.muted, fontSize: 12, fontWeight: "700" }}
              >
                {e.movie.title}
              </Text>
              <Text style={{ color: COLORS.muted, fontSize: 12 }}>{t("saga.missing")}</Text>
            </View>
          ),
        )}
      </ScrollView>
    </TvSection>
  );
}

/** A movie's page on a TV (D128). */
export function TvMovie({ m }: { m: Schemas["MovieDetail"] }) {
  const { t, i18n } = useTranslation();
  const played = useSetPlayed();
  // The file's own length first: TMDB's runtime is rounded, or missing.
  const duration =
    m.file?.media?.duration_ms ?? (m.runtime_minutes ? m.runtime_minutes * 60_000 : null);
  const resume = m.position_ms > 0 && !m.played;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: COLORS.bg }}
      contentContainerStyle={{ paddingBottom: 60 }}
    >
      <TvDetailHero
        backdrop={imageUrl(m.backdrop_path ?? m.poster_path, "w1280")}
        title={m.title}
        meta={
          <TvMeta
            parts={[
              m.year ? String(m.year) : null,
              formatRuntime(duration, i18n.language),
              m.played ? t("detail.watched") : null,
            ]}
          >
            <TvRating ratings={m.ratings} />
            {m.collection ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <Layers color={COLORS.accent} size={13} />
                <Text style={{ color: COLORS.fg, fontSize: 13, fontWeight: "600" }}>
                  {m.collection.name}
                </Text>
              </View>
            ) : null}
          </TvMeta>
        }
        overview={m.overview}
        actions={
          <>
            <Button
              testID="play"
              variant="primary"
              tvFocus
              icon={<Play color={COLORS.accentInk} size={16} fill={COLORS.accentInk} />}
              onPress={() => router.push(`/watch/movie/${m.id}`)}
            >
              {resume ? t("common.resume") : t("common.play")}
            </Button>
            {resume ? (
              <Button
                testID="restart"
                icon={<RotateCcw color={COLORS.fg} size={16} />}
                onPress={() => router.push(`/watch/movie/${m.id}?restart=1`)}
              >
                {t("detail.restart")}
              </Button>
            ) : null}
            <MovieWatchlistButton movie={m} />
            <Button
              testID="played"
              icon={<Check color={COLORS.fg} size={16} />}
              onPress={() => played.mutate({ kind: "movie", id: m.id, played: !m.played })}
            >
              {m.played ? t("detail.markUnwatched") : t("detail.markWatched")}
            </Button>
          </>
        }
        footer={resume ? <TvProgress positionMs={m.position_ms} durationMs={duration} /> : null}
      />
      {m.collection ? <Saga id={m.collection.id} movieId={m.id} /> : null}
    </ScrollView>
  );
}
