import { formatRuntime } from "@batvision/core/format";
import { useQuery } from "@tanstack/react-query";
import { router, useLocalSearchParams } from "expo-router";
import { Check, Download, Layers, Play } from "lucide-react-native";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View } from "react-native";
import { GestureDetector, usePanGesture } from "react-native-gesture-handler";
import { Hero, LocalMark, WatchedMark } from "../../components/Detail";
import { Pressable } from "../../components/Pressable";
import { TvMovie } from "../../components/tv/TvMovie";
import {
  Button,
  COLORS,
  ErrorText,
  LoadError,
  Loading,
  Muted,
  Rating,
  Screen,
} from "../../components/ui";
import { MovieWatchlistButton } from "../../components/Watchlist";
import { imageUrl } from "../../lib/api";
import { movieNeighbours } from "../../lib/browse";
import { movieQuery, useManualDownload, useSetPlayed } from "../../lib/queries";
import { ui } from "../../lib/scale";
import { session } from "../../lib/session";
import { useLocalItem } from "../../lib/sync";
import { IS_TV, TV_EDGE, tvTail } from "../../lib/tv";

export default function MovieScreen() {
  const { t, i18n } = useTranslation();
  const id = Number(useLocalSearchParams<{ id: string }>().id);
  const movie = useQuery(movieQuery(id));
  const download = useManualDownload();
  const played = useSetPlayed();
  const local = useLocalItem("movie", id);
  const [requested, setRequested] = useState(false);
  // A horizontal swipe goes to the previous or next movie of the list it was opened from.
  const { previous, next } = movieNeighbours(id);
  const swipe = usePanGesture({
    activeOffsetX: [-30, 30],
    failOffsetY: [-20, 20],
    runOnJS: true,
    onDeactivate: (e) => {
      const target = e.translationX < -80 ? next : e.translationX > 80 ? previous : undefined;
      if (target !== undefined) router.replace(`/movie/${target}`);
    },
  });
  if (movie.isError) return <LoadError onRetry={() => void movie.refetch()} />;
  if (movie.isPending) return <Loading />;
  const m = movie.data;
  if (!m) return <Loading />;
  // A TV has its own page, the picture over the whole screen (D128).
  if (IS_TV) return <TvMovie m={m} />;
  const resume = m.position_ms > 0 && !m.played;
  return (
    <Screen edges={[]}>
      <GestureDetector gesture={swipe}>
        <ScrollView fadingEdgeLength={TV_EDGE} contentContainerClassName={tvTail("pb-10")}>
          <Hero backdrop={imageUrl(m.backdrop_path ?? m.poster_path, "w1280")}>
            <Text testID="title" className="text-2xl font-bold text-fg">
              {m.title}
            </Text>
            <View className="flex-row flex-wrap items-center gap-3">
              {m.year ? <Muted>{String(m.year)}</Muted> : null}
              {m.runtime_minutes ? (
                <Muted>{formatRuntime(m.runtime_minutes * 60_000, i18n.language) ?? ""}</Muted>
              ) : null}
              <Rating ratings={m.ratings} />
              {m.played ? <WatchedMark /> : null}
              <LocalMark kind="movie" id={id} />
            </View>
            {m.collection ? (
              <Pressable
                testID="saga-link"
                accessibilityRole="link"
                accessibilityHint={t("saga.open")}
                onPress={() => router.push(`/saga/${m.collection?.id}`)}
                className="flex-row items-center gap-1.5 self-start rounded-full bg-surface-2 px-3 py-1.5 active:opacity-70"
              >
                <Layers color={COLORS.accent} size={ui(14)} />
                <Text className="text-xs font-semibold text-fg">{m.collection.name}</Text>
              </Pressable>
            ) : null}
          </Hero>
          {/* On a TV, the actions sit side by side under the title, Play first (D112). */}
          <View
            className={`w-full max-w-3xl self-center p-4 ${IS_TV ? "flex-row flex-wrap gap-3" : "gap-4"}`}
          >
            <Button
              testID="play"
              variant="primary"
              tvFocus
              icon={<Play color={COLORS.accentInk} size={ui(18)} />}
              onPress={() => router.push(`/watch/movie/${id}`)}
            >
              {resume ? t("common.resume") : t("common.play")}
            </Button>
            <MovieWatchlistButton movie={m} />
            {/* A TV streams only (D110). */}
            {!local && !IS_TV ? (
              <Button
                testID="download"
                icon={<Download color={COLORS.fg} size={ui(18)} />}
                loading={download.isPending}
                disabled={requested}
                onPress={() => {
                  const deviceId = session().deviceId;
                  if (deviceId == null) return;
                  download.mutate(
                    { device_id: deviceId, kind: "movie", id },
                    { onSuccess: () => setRequested(true) },
                  );
                }}
              >
                {requested ? t("mobile.requested") : t("mobile.downloadHere")}
              </Button>
            ) : null}
            <ErrorText>{download.error ? String(download.error.message) : null}</ErrorText>
            <Button
              icon={<Check color={COLORS.fg} size={ui(18)} />}
              onPress={() => played.mutate({ kind: "movie", id, played: !m.played })}
            >
              {m.played ? t("detail.markUnwatched") : t("detail.markWatched")}
            </Button>
            {m.overview ? (
              <Text className="w-full text-base leading-6 text-muted">{m.overview}</Text>
            ) : null}
          </View>
        </ScrollView>
      </GestureDetector>
    </Screen>
  );
}
