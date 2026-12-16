import { episodeCode, formatRuntime } from "@batvision/core/format";
import type { TFunction } from "i18next";
import type { Schemas } from "./api";

/** What the top of the TV's Home says about the item under the remote (D128). */
export type Featured = {
  key: string;
  /** Above the title, in amber: "Resume · 18 min left", "Next up". */
  kicker: string | null;
  title: string;
  /** Year, runtime, episode: whatever the item has. */
  meta: string[];
  /** TMDB's rating out of 10, else the first one, formatted. */
  rating: string | null;
  overview: string | null;
  /** The wide picture behind (a TMDB path). */
  backdrop: string | null;
  /** Hints for the remote: OK plays, holding OK opens the page. */
  plays: boolean;
};

type T = TFunction;

function rating(ratings: Schemas["Rating"][] | undefined, lang: string): string | null {
  const r = ratings?.find((x) => x.source === "tmdb") ?? ratings?.[0];
  if (!r) return null;
  return ((r.value / r.scale) * 10).toLocaleString(lang, {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
}

/** Time left, rounded to the minute: "18 min", "1 h 12". */
export function timeLeft(positionMs: number, durationMs: number | null | undefined, lang: string) {
  if (!durationMs || positionMs <= 0 || positionMs >= durationMs) return null;
  const left = Math.max(60_000, Math.round((durationMs - positionMs) / 60_000) * 60_000);
  return formatRuntime(left, lang);
}

/** An item of "Continue watching" (`resume`) or "Next up". */
export function featuredFromHome(
  item: Schemas["HomeItem"],
  section: "resume" | "next",
  t: T,
  lang: string,
): Featured {
  const left = timeLeft(item.position_ms, item.duration_ms, lang);
  const episode = item.kind === "episode";
  const code = episode ? episodeCode(item.season_number, item.episode_number) : null;
  const kicker =
    section === "next"
      ? [t("home.nextUp"), code].filter(Boolean).join(" · ")
      : [t("common.resume"), code, left ? t("common.remaining", { time: left }) : null]
          .filter(Boolean)
          .join(" · ");
  const meta = episode
    ? [item.subtitle ?? null].filter((x): x is string => !!x)
    : [formatRuntime(item.duration_ms, lang)].filter((x): x is string => !!x);
  return {
    key: `${item.kind}-${item.id}`,
    kicker,
    title: item.title,
    meta,
    rating: null,
    overview: item.overview ?? null,
    backdrop: item.backdrop_path ?? item.image_path ?? null,
    plays: true,
  };
}

export function featuredFromMovie(m: Schemas["MovieSummary"], lang: string): Featured {
  return {
    key: `movie-${m.id}`,
    kicker: null,
    title: m.title,
    meta: [m.year ? String(m.year) : null, formatRuntime(m.duration_ms, lang)].filter(
      (x): x is string => !!x,
    ),
    rating: rating(m.ratings, lang),
    overview: null,
    backdrop: m.backdrop_path ?? null,
    plays: false,
  };
}

export function featuredFromSeries(s: Schemas["SeriesSummary"], t: T, lang: string): Featured {
  return {
    key: `series-${s.id}`,
    kicker: null,
    title: s.title,
    meta: [
      s.year ? String(s.year) : null,
      s.episode_count ? t("detail.episodeCount", { count: s.episode_count }) : null,
    ].filter((x): x is string => !!x),
    rating: rating(s.ratings, lang),
    overview: null,
    backdrop: s.backdrop_path ?? null,
    plays: false,
  };
}
