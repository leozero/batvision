import { episodeCode, formatRuntime, progressRatio } from "@batvision/core/format";
import { Image } from "expo-image";
import { router } from "expo-router";
import { Check, CheckCircle2, Play } from "lucide-react-native";
import { type ComponentRef, type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, TVFocusGuideView, View } from "react-native";
import { imageUrl, type Schemas } from "../../lib/api";
import { COLORS } from "../../lib/colors";
import { useSetPlayed } from "../../lib/queries";
import { TV_SIZE } from "../../lib/tv";
import { timeLeft } from "../../lib/tvHome";
import { Pressable } from "../Pressable";
import { Button } from "../ui";
import { TvRating } from "./TvDetail";

type Episode = Schemas["EpisodeSummary"];

/** An episode card: a 16:9 still, a little wider than Home's, four to a screen. */
const STILL = { width: 208, height: 117 };

function duration(e: Episode) {
  return e.duration_ms ?? (e.runtime_minutes ? e.runtime_minutes * 60_000 : null);
}

function number(e: Episode) {
  return e.episode_number_end
    ? `${e.episode_number}-${e.episode_number_end}`
    : String(e.episode_number);
}

/** A season's pill: the chosen one pale, the one under the remote amber. */
function Chip({
  label,
  chosen,
  testID,
  icon,
  disabled,
  onPress,
}: {
  label: string;
  chosen?: boolean;
  testID?: string;
  icon?: (color: string) => ReactNode;
  disabled?: boolean;
  onPress: () => void;
}) {
  const [focused, setFocused] = useState(false);
  const color = focused ? COLORS.accentInk : chosen ? COLORS.fg : COLORS.muted;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ selected: !!chosen, disabled: !!disabled }}
      noRing
      disabled={disabled}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPress={onPress}
      style={{
        height: 32,
        paddingHorizontal: 16,
        borderRadius: 16,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        opacity: disabled ? 0.5 : 1,
        backgroundColor: focused
          ? COLORS.accent
          : chosen
            ? "rgba(244,244,246,0.22)"
            : "rgba(244,244,246,0.08)",
        transform: focused ? [{ scale: 1.05 }] : undefined,
      }}
    >
      {icon?.(color)}
      <Text style={{ color, fontSize: 13, fontWeight: chosen || focused ? "800" : "600" }}>
        {label}
      </Text>
    </Pressable>
  );
}

/** The seasons side by side, and marking the chosen one watched at their end. */
export function TvSeasons({
  seasons,
  season,
  onSeason,
  seasonPlayed,
  onMarkSeason,
  marking,
}: {
  seasons: Schemas["SeasonSummary"][];
  season: number | null;
  onSeason: (n: number) => void;
  /** Unknown until the season's episodes are. */
  seasonPlayed: boolean | null;
  onMarkSeason: () => void;
  marking: boolean;
}) {
  const { t } = useTranslation();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={{ gap: 10, paddingHorizontal: 48, paddingVertical: 6 }}
    >
      {seasons.map((x) => (
        <Chip
          key={x.season_number}
          testID={`season-${x.season_number}`}
          chosen={x.season_number === season}
          label={
            x.season_number === 0
              ? t("detail.specials")
              : t("detail.season", { number: x.season_number })
          }
          onPress={() => onSeason(x.season_number)}
        />
      ))}
      <Chip
        testID="played-season"
        disabled={seasonPlayed === null || marking}
        icon={(color) => (
          <CheckCircle2
            color={seasonPlayed && color !== COLORS.accentInk ? COLORS.success : color}
            size={14}
          />
        )}
        label={seasonPlayed ? t("detail.markSeasonUnwatched") : t("detail.markSeasonWatched")}
        onPress={onMarkSeason}
      />
    </ScrollView>
  );
}

function EpisodeCard({
  e,
  setRef,
  onFocus,
}: {
  e: Episode;
  setRef?: (v: ComponentRef<typeof View> | null) => void;
  onFocus: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [focused, setFocused] = useState(false);
  const length = duration(e);
  const progress = e.played ? 0 : progressRatio(e.position_ms, length);
  const still = imageUrl(e.still_path, "w500");
  return (
    <View style={{ width: STILL.width, gap: 8 }}>
      <Pressable
        // The guide sends the remote to the card itself: a View around it takes no focus.
        ref={setRef}
        testID={`episode-${e.id}`}
        accessibilityRole="button"
        accessibilityLabel={`${t("common.play")} ${episodeCode(e.season_number, e.episode_number)}`}
        noRing
        onFocus={() => {
          setFocused(true);
          onFocus();
        }}
        onBlur={() => setFocused(false)}
        onPress={() => router.push(`/watch/episode/${e.id}`)}
        style={{
          ...STILL,
          borderRadius: 8,
          backgroundColor: COLORS.surface2,
          ...(focused
            ? {
                transform: [{ scale: 1.08 }],
                outlineColor: COLORS.accent,
                outlineStyle: "solid" as const,
                outlineWidth: 2,
                outlineOffset: 3,
                boxShadow: "0 12px 26px rgba(0,0,0,0.7)",
              }
            : null),
        }}
      >
        <View style={{ flex: 1, borderRadius: 8, overflow: "hidden" }}>
          {still ? (
            <Image
              source={{ uri: still }}
              style={{ width: "100%", height: "100%", opacity: e.played && !focused ? 0.55 : 1 }}
              contentFit="cover"
            />
          ) : focused ? null : (
            // No still: its number, which gives way to the play mark under the remote.
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
              <Text style={{ color: COLORS.faint, fontSize: 22, fontWeight: "800" }}>
                {`E${number(e)}`}
              </Text>
            </View>
          )}
          {focused ? (
            <View
              style={{
                position: "absolute",
                inset: 0,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <View
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 18,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: "rgba(0,0,0,0.55)",
                }}
              >
                <Play color={COLORS.fg} fill={COLORS.fg} size={15} />
              </View>
            </View>
          ) : null}
          {e.played ? (
            <View
              style={{
                position: "absolute",
                top: 6,
                right: 6,
                width: 18,
                height: 18,
                borderRadius: 9,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: COLORS.accent,
              }}
            >
              <Check color={COLORS.accentInk} size={11} strokeWidth={3} />
            </View>
          ) : null}
          {progress ? (
            <View
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: 0,
                height: 4,
                backgroundColor: "rgba(244,244,246,0.25)",
              }}
            >
              <View
                style={{
                  width: `${Math.round(progress * 100)}%`,
                  height: 4,
                  backgroundColor: COLORS.accent,
                }}
              />
            </View>
          ) : null}
        </View>
      </Pressable>
      <View style={{ gap: 2 }}>
        <Text numberOfLines={1} style={{ color: COLORS.faint, fontSize: TV_SIZE.small }}>
          {[t("detail.episode", { number: number(e) }), formatRuntime(length, i18n.language)]
            .filter(Boolean)
            .join(" · ")}
        </Text>
        <Text
          numberOfLines={1}
          style={{
            color: focused ? COLORS.fg : "#c9c9d3",
            fontSize: 14,
            fontWeight: focused ? "800" : "600",
          }}
        >
          {e.title ?? t("detail.episode", { number: number(e) })}
        </Text>
      </View>
    </View>
  );
}

/** Under the cards: the episode under the remote, its summary and its Watched button. */
function EpisodeInfo({ e }: { e: Episode }) {
  const { t, i18n } = useTranslation();
  const setPlayed = useSetPlayed();
  const left = e.played ? null : timeLeft(e.position_ms, duration(e), i18n.language);
  const facts = [
    episodeCode(e.season_number, e.episode_number),
    formatRuntime(duration(e), i18n.language),
    e.air_date
      ? new Date(e.air_date).toLocaleDateString(i18n.language, { dateStyle: "medium" })
      : null,
    left ? t("common.remaining", { time: left }) : null,
  ].filter(Boolean);
  return (
    <View style={{ paddingHorizontal: 48, gap: 8, maxWidth: 640 }}>
      <Text
        numberOfLines={1}
        style={{ color: COLORS.fg, fontSize: TV_SIZE.rowTitle, fontWeight: "800" }}
      >
        {e.title ?? t("detail.episode", { number: number(e) })}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text style={{ color: "#c9c9d3", fontSize: 14 }}>{facts.join(" · ")}</Text>
        <TvRating ratings={e.ratings} />
      </View>
      {e.overview ? (
        <Text
          numberOfLines={3}
          style={{ color: "#c9c9d3", fontSize: TV_SIZE.body, lineHeight: 21, maxWidth: 560 }}
        >
          {e.overview}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", marginTop: 4 }}>
        <Button
          testID={`played-episode-${e.id}`}
          icon={<Check color={COLORS.fg} size={16} />}
          loading={setPlayed.isPending}
          onPress={() => setPlayed.mutate({ kind: "episode", id: e.id, played: !e.played })}
        >
          {e.played ? t("detail.markUnwatched") : t("detail.markWatched")}
        </Button>
      </View>
    </View>
  );
}

/**
 * A season's episodes on a TV (D128): a row of 16:9 cards, OK plays; the one under the
 * remote is told about below, with its Watched button. Down from the seasons, the remote
 * lands on the next episode to watch, then on the one it left.
 */
export function TvEpisodes({
  episodes,
  upNextId,
  onFocusRow,
}: {
  episodes: Episode[];
  upNextId: number | null | undefined;
  /** The remote is on a card: the page shows the seasons, the cards and what's below. */
  onFocusRow?: () => void;
}) {
  const [shownId, setShownId] = useState<number | null>(null);
  const [target, setTarget] = useState<ComponentRef<typeof View> | null>(null);
  const row = useRef<ComponentRef<typeof ScrollView>>(null);
  if (!episodes.length) return null;
  const start =
    episodes.find((e) => e.id === upNextId) ?? episodes.find((e) => !e.played) ?? episodes[0];
  const shown = episodes.find((e) => e.id === shownId) ?? start;
  return (
    <View style={{ gap: 14 }}>
      <TVFocusGuideView
        // From the seasons or from the button below, the remote comes back to the episode
        // told about: the next one to watch at first, then the last one it was on.
        destinations={target ? [target] : undefined}
      >
        <ScrollView
          ref={row}
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 16, paddingHorizontal: 48, paddingVertical: 10 }}
        >
          {episodes.map((e, i) => (
            <EpisodeCard
              key={e.id}
              e={e}
              setRef={e.id === shown?.id ? setTarget : undefined}
              onFocus={() => {
                setShownId(e.id);
                // The card under the remote second from the left: grown, it stays on the
                // screen, with the one before it in sight.
                row.current?.scrollTo({ x: Math.max(0, (i - 1) * (STILL.width + 16)) });
                onFocusRow?.();
              }}
            />
          ))}
        </ScrollView>
      </TVFocusGuideView>
      {shown ? <EpisodeInfo e={shown} /> : null}
    </View>
  );
}
