import { describe, expect, it } from "@jest/globals";
import type { TFunction } from "i18next";
import type { Schemas } from "./api";
import { featuredFromBook, featuredFromHome, featuredFromMovie, timeLeft } from "./tvHome";

// Keys and their options, enough to read what was asked for.
const t = ((key: string, options?: Record<string, unknown>) =>
  options ? `${key}(${Object.values(options).join(",")})` : key) as unknown as TFunction;

const episode: Schemas["HomeItem"] = {
  id: 7,
  kind: "episode",
  title: "Les Veilleurs",
  subtitle: "Le quai",
  season_number: 2,
  episode_number: 5,
  series_id: 3,
  position_ms: 30 * 60_000,
  duration_ms: 48 * 60_000,
  overview: "Une équipe de nuit.",
  backdrop_path: "/series.jpg",
  image_path: "/still.jpg",
};

describe("timeLeft", () => {
  it("rounds what's left to the minute", () => {
    expect(timeLeft(30 * 60_000, 48 * 60_000, "fr")).toBe("18 min");
    expect(timeLeft(10 * 60_000, 82 * 60_000, "fr")).toBe("1 h 12");
  });

  it("says at least a minute near the end", () => {
    expect(timeLeft(47 * 60_000 + 50_000, 48 * 60_000, "fr")).toBe("1 min");
  });

  it("has nothing to say before the start, after the end or without a duration", () => {
    expect(timeLeft(0, 48 * 60_000, "fr")).toBeNull();
    expect(timeLeft(48 * 60_000, 48 * 60_000, "fr")).toBeNull();
    expect(timeLeft(10_000, null, "fr")).toBeNull();
  });
});

describe("featuredFromHome", () => {
  it("resumes an episode: its code and the time left above the series' title", () => {
    const f = featuredFromHome(episode, "resume", t, "fr");
    expect(f.kicker).toBe("common.resume · S2 · E5 · common.remaining(18 min)");
    expect(f.title).toBe("Les Veilleurs");
    expect(f.meta).toEqual(["Le quai"]);
    expect(f.overview).toBe("Une équipe de nuit.");
    expect(f.ok).toBe("play");
  });

  it("puts the series' picture behind an episode, its still only without one", () => {
    expect(featuredFromHome(episode, "resume", t, "fr").backdrop).toBe("/series.jpg");
    expect(featuredFromHome({ ...episode, backdrop_path: null }, "resume", t, "fr").backdrop).toBe(
      "/still.jpg",
    );
  });

  it("names the next episode without a time left", () => {
    const f = featuredFromHome({ ...episode, position_ms: 0 }, "next", t, "fr");
    expect(f.kicker).toBe("home.nextUp · S2 · E5");
  });

  it("gives a movie's runtime", () => {
    const f = featuredFromHome(
      {
        ...episode,
        kind: "movie",
        title: "Marée basse",
        subtitle: null,
        season_number: null,
        episode_number: null,
        duration_ms: 112 * 60_000,
      },
      "resume",
      t,
      "fr",
    );
    expect(f.kicker).toBe("common.resume · common.remaining(1 h 22)");
    expect(f.meta).toEqual(["1 h 52"]);
  });
});

describe("featuredFromMovie", () => {
  it("gives the year, the runtime and TMDB's rating out of 10", () => {
    const f = featuredFromMovie(
      {
        id: 1,
        title: "Nord",
        year: 2022,
        duration_ms: 125 * 60_000,
        added_at: 0,
        in_watchlist: false,
        played: false,
        position_ms: 0,
        ratings: [{ source: "tmdb", value: 7.14, scale: 10, votes: 10 }],
      },
      "fr",
    );
    expect(f.meta).toEqual(["2022", "2 h 05"]);
    expect(f.rating).toBe("7,1");
    expect(f.ok).toBeUndefined();
  });
});

describe("featuredFromBook", () => {
  const book = {
    id: 4,
    format: "cbz",
    title: "Berserk T03",
    series_title: "Berserk",
    number: 3,
    page_count: 230,
    progress: 0.42,
  } as Schemas["BookSummary"];

  it("resumes a volume: how far it is above its name, OK reads", () => {
    const f = featuredFromBook(book, "/cover", t);
    expect(f.kicker).toBe("books.resume · 42 %");
    expect(f.title).toBe("Berserk · books.volume(3)");
    expect(f.meta).toEqual(["books.pages(230)"]);
    expect([f.cover, f.ok]).toEqual(["/cover", "read"]);
  });

  it("puts forward the next volume", () => {
    expect(featuredFromBook({ ...book, progress: 0 }, "/cover", t).kicker).toBe("home.nextUp");
  });
});
