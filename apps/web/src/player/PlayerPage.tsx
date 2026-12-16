import type { LocalPlayback } from "@batvision/bridge";
import { defaultSubtitle, type TrackPreferences, trackLanguage } from "@batvision/core/languages";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useNavigate,
  useParams,
  useRouter,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
import Hls from "hls.js";
import type { TFunction } from "i18next";
import {
  ArrowLeft,
  Check,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Settings,
  SkipForward,
  Subtitles,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { cx, IconButton, Spinner } from "../components/ui";
import { ApiError, api, call, type Schemas } from "../lib/api";
import { formatBytes } from "../lib/bytes";
import { desktop, localPlaybackQuery } from "../lib/desktop";
import { errorText } from "../lib/errors";
import { episodeCode, formatClock, languageName, sameLanguage } from "../lib/format";
import {
  episodeQuery,
  invalidateLibrary,
  meQuery,
  movieQuery,
  preferencesQuery,
} from "../lib/queries";
import { detectCapabilities } from "./capabilities";
import {
  canFullscreen,
  enterFullscreen,
  exitFullscreen,
  isFullscreen,
  onFullscreenChange,
} from "./fullscreen";
import { type MenuEntry, menuMove, menuStart } from "./menuNav";
import {
  autoStep,
  LEVELS,
  type Quality,
  type QualityMode,
  type QualityOption,
  readAutoLevel,
  readQualityMode,
  saveAutoLevel,
  saveQualityMode,
  UP_PROBATION_MS,
} from "./quality";

type Info = Schemas["PlaybackInfo"];

/** Watched at 90 % (D36). */
const isPlayed = (positionMs: number, durationMs: number | null | undefined) =>
  !!durationMs && positionMs >= durationMs * 0.9;

/** An audio track as the <video> lists it (Chromium's AudioVideoTracks, on in Electron). */
type ElementAudioTrack = { language: string; label: string; enabled: boolean };
const elementAudioTracks = (video: HTMLVideoElement) =>
  (video as HTMLVideoElement & { audioTracks?: ArrayLike<ElementAudioTrack> }).audioTracks;

/** A downloaded copy's audio tracks, read from the file once it's loaded (D40). */
type LocalAudio = { language: string | null; title: string | null };

/** The audio menu of a downloaded copy; the language asked for when downloading plays first. */
function localAudioMenu(
  local: LocalPlayback,
  tracks: readonly LocalAudio[],
  chosen: number | null | undefined,
): Pick<Info, "audio_tracks" | "audio_index"> {
  if (!tracks.length) {
    return {
      audio_tracks: [{ index: 0, codec: "aac", kind: "normal", language: local.audioLanguage }],
      audio_index: 0,
    };
  }
  const preferred = tracks.findIndex((a) => sameLanguage(a.language, local.audioLanguage));
  return {
    audio_tracks: tracks.map((a, index) => ({ index, codec: "aac", kind: "normal", ...a })),
    audio_index: chosen ?? Math.max(0, preferred),
  };
}

/** A downloaded copy, described like a direct-play session. */
function localInfo(
  local: LocalPlayback,
  opts: StartOptions,
  restart: boolean | undefined,
  tracks: readonly LocalAudio[],
  prefs: TrackPreferences | undefined,
  language: string,
): Info {
  // The account's preferences when known (D103); offline before they were ever loaded,
  // only a "forced" track.
  const forced = defaultSubtitle(local.subtitles, local.audioLanguage, prefs, language);
  const chosen =
    opts.subtitle === undefined
      ? forced
      : opts.subtitle === null || opts.subtitle === "off"
        ? -1
        : Number(opts.subtitle.slice(1));
  const sub = chosen >= 0 ? local.subtitles[chosen] : undefined;
  return {
    method: "direct",
    hls: false,
    url: local.url,
    start_ms:
      opts.startMs !== undefined ? Math.round(opts.startMs) : restart ? 0 : local.positionMs,
    duration_ms: local.durationMs,
    ...localAudioMenu(local, tracks, opts.audio),
    subtitles: local.subtitles.map((s, i) => ({
      id: `l${i}`,
      external: true,
      text: true,
      kind: s.kind as Schemas["TrackKind"],
      language: s.language,
    })),
    subtitle: sub ? `l${chosen}` : null,
    subtitle_url: sub?.url ?? null,
    next_episode_id: local.nextEpisodeId,
    session_id: null,
    quality: "max",
    qualities: [],
    // Downloads are made from the default version (D102); no choice offline.
    media_file_id: 0,
    versions: [],
  };
}
type Kind = "movie" | "episode";
type StartOptions = {
  startMs?: number;
  audio?: number | null;
  subtitle?: string | null;
  remember?: boolean;
  quality?: Quality;
  /** Another version (media file) of the item (D102). */
  version?: number;
};

const PROGRESS_EVERY_MS = 10_000;
/** How often Auto looks at the network. */
const AUTO_EVERY_MS = 2_000;
/** Buffering this soon after a seek is not the network's fault. */
const SEEK_GRACE_MS = 3_000;
/** Throughput samples (HLS segments) needed before trusting the estimate. */
const MIN_SAMPLES = 3;

/** The level to ask for when nothing plays yet. */
function initialQuality(): Quality {
  const mode = readQualityMode();
  return mode === "auto" ? readAutoLevel() : mode;
}
const NEXT_COUNTDOWN_S = 10;

function readVolume() {
  try {
    const v = Number(localStorage.getItem("bv.volume"));
    return Number.isFinite(v) && v > 0 ? Math.min(1, v) : 1;
  } catch {
    return 1;
  }
}

/** iPhone's own full-screen player, which hides our subtitles: there it draws the track. */
function nativeFullscreen(video: HTMLVideoElement | null): boolean {
  return !!(video as { webkitDisplayingFullscreen?: boolean } | null)?.webkitDisplayingFullscreen;
}

export function PlayerPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const router = useRouter();
  const qc = useQueryClient();
  const params = useParams({ strict: false }) as { kind: Kind; id: string };
  const { restart } = useSearch({ strict: false }) as { restart?: boolean };
  const kind: Kind = params.kind === "episode" ? "episode" : "movie";
  const id = Number(params.id);
  // Desktop app: a downloaded copy is played from disk, and is the only option offline.
  const offlineRoute = useRouterState({
    select: (s) => s.location.pathname.startsWith("/offline"),
  });
  const localQuery = useQuery({ ...localPlaybackQuery(kind, id), enabled: !!desktop });
  const local = localQuery.data ?? null;
  const localPending = !!desktop && localQuery.isPending;
  const localRef = useRef(local);
  localRef.current = local;
  // `?restart=true` applies until a stream of this item started: a later start (a new
  // session after a network loss) resumes where the viewer is, not at 0:00.
  const restartRef = useRef(false);
  const restartFor = useRef("");
  if (restartFor.current !== `${kind}:${id}:${restart}`) {
    restartFor.current = `${kind}:${id}:${restart}`;
    restartRef.current = !!restart;
  }

  const movie = useQuery({ ...movieQuery(id), enabled: kind === "movie" && !offlineRoute });
  const episode = useQuery({ ...episodeQuery(id), enabled: kind === "episode" && !offlineRoute });
  const title =
    (kind === "movie" ? movie.data?.title : episode.data?.series_title) ?? local?.meta.title;
  const ep = episode.data
    ? {
        season: episode.data.season_number,
        number: episode.data.episode_number,
        title: episode.data.title,
      }
    : local && kind === "episode"
      ? {
          season: local.meta.seasonNumber,
          number: local.meta.episodeNumber,
          title: local.meta.episodeTitle,
        }
      : null;
  const subtitle = ep
    ? `${episodeCode(ep.season, ep.number)}${ep.title ? ` — ${ep.title}` : ""}`
    : null;

  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const loadedUrl = useRef<string | null>(null);
  const localAudio = useRef<LocalAudio[]>([]);
  const { data: me } = useQuery({ ...meQuery, enabled: !offlineRoute });
  const { data: prefs } = useQuery({ ...preferencesQuery, enabled: !offlineRoute });
  const prefsRef = useRef<TrackPreferences | undefined>(prefs);
  prefsRef.current = prefs;
  const trackLanguageRef = useRef("fre");
  trackLanguageRef.current = trackLanguage(me?.language ?? i18n.language);
  const capabilities = useMemo(() => detectCapabilities(), []);

  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(true);
  const [time, setTime] = useState(0); // media time, ms
  const [bufferedEnd, setBufferedEnd] = useState(0); // media time, ms
  const [volume, setVolume] = useState(readVolume);
  const [muted, setMuted] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenAvailable, setFullscreenAvailable] = useState(true);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [panel, setPanel] = useState<"tracks" | "quality" | null>(null);
  const [qualityMode, setQualityMode] = useState<QualityMode>(readQualityMode);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [cue, setCue] = useState<string | null>(null);
  // Timeline thumbnails (D99) of the version playing (D102), once it is known: the
  // server makes them on first ask, so ask again meanwhile.
  const version = info && !local ? info.media_file_id : undefined;
  const trickplay = useQuery({
    queryKey: ["trickplay", kind, id, version],
    queryFn: () =>
      call(
        api.GET("/api/playback/trickplay", {
          params: { query: { kind, id, media_file_id: version } },
        }),
      ),
    enabled: !offlineRoute && (!!local || version !== undefined),
    retry: false,
    refetchInterval: (q) => (q.state.data?.status === "pending" ? 10_000 : false),
  });
  const thumbnails = trickplay.data?.status === "ready" ? trickplay.data : undefined;
  useEffect(() => {
    // Fetched ahead: the first hover shows a picture, not a blank box.
    for (const sheet of thumbnails?.sheets ?? []) new Image().src = sheet;
  }, [thumbnails]);

  const offset = info?.hls ? info.start_ms : 0;
  const duration = info?.duration_ms ?? 0;
  const timeRef = useRef(0);
  // Touch screens: a tap shows the controls; a double tap on a side goes back or forward
  // 10 s, again for each extra tap. A mouse keeps click to pause, double click for full screen.
  const touchRef = useRef(false);
  const lastTap = useRef<{ at: number; side: "left" | "right" | null; seeking: boolean }>({
    at: 0,
    side: null,
    seeking: false,
  });
  const [seekFlash, setSeekFlash] = useState<{ side: "left" | "right"; total: number } | null>(
    null,
  );
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  timeRef.current = time;
  const infoRef = useRef<Info | null>(null);
  infoRef.current = info;

  // ---- Session ---------------------------------------------------------------------------
  // Counts the calls to `start`: only the answer to the latest one is used.
  const startSeq = useRef(0);
  // Read through refs, not dependencies: a new `t` (the profile refetched on returning to
  // the tab) or a refetched local copy must not start the stream over.
  const tRef = useRef(t);
  tRef.current = t;
  const start = useCallback(
    async (opts: StartOptions = {}) => {
      if (localPending) return;
      startSeq.current += 1;
      const seq = startSeq.current;
      const restart = restartRef.current;
      const local = localRef.current;
      const t = tRef.current;
      setError(null);
      if (local) {
        // Same file (new subtitles): nothing reloads, so no `canplay` would end the spinner.
        if (loadedUrl.current !== local.url) setWaiting(true);
        setInfo(
          localInfo(
            local,
            opts,
            restart,
            localAudio.current,
            prefsRef.current,
            trackLanguageRef.current,
          ),
        );
        return;
      }
      setWaiting(true);
      if (offlineRoute) {
        setError(t("player.error"));
        setWaiting(false);
        return;
      }
      try {
        const next = await call(
          api.POST("/api/playback", {
            body: {
              kind,
              id,
              capabilities,
              start_ms:
                opts.startMs !== undefined ? Math.round(opts.startMs) : restart ? 0 : undefined,
              audio_index: opts.audio ?? undefined,
              subtitle: opts.subtitle === undefined ? undefined : (opts.subtitle ?? "off"),
              remember: opts.remember ?? false,
              quality: opts.quality ?? infoRef.current?.quality ?? initialQuality(),
              // The version playing stays (a seek, a track): the server only remembers changes.
              media_file_id: (opts.version ?? infoRef.current?.media_file_id) || undefined,
            },
          }),
        );
        const previous = infoRef.current;
        // A newer request is on its way (held arrow key, double seek): this answer is dropped.
        if (seq !== startSeq.current) {
          if (next.session_id && next.session_id !== previous?.session_id) {
            void api.POST("/api/playback/stop", { body: { session_id: next.session_id } });
          }
          return;
        }
        if (previous?.session_id && previous.session_id !== next.session_id) {
          void api.POST("/api/playback/stop", { body: { session_id: previous.session_id } });
        }
        setInfo(next);
      } catch (e) {
        if (seq !== startSeq.current) return;
        setError(e instanceof ApiError ? errorText(t, e) : t("player.error"));
        setWaiting(false);
      }
    },
    [kind, id, capabilities, localPending, offlineRoute],
  );

  useEffect(() => {
    void start();
  }, [start]);
  // Once a stream of the item is set up, `?restart=true` has been honoured.
  useEffect(() => {
    if (info) restartRef.current = false;
  }, [info]);

  // Whether the current stream already asked for a new session after losing its own.
  const resumed = useRef(false);
  const startRef = useRef(start);
  startRef.current = start;

  // Load the stream into the <video>.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !info) return;
    if (loadedUrl.current === info.url) return; // same file: only the subtitles changed
    loadedUrl.current = info.url;
    hlsRef.current?.destroy();
    hlsRef.current = null;
    const auto = autoRef.current;
    auto.started = false;
    auto.stalls = [];
    auto.stallingSince = null;
    auto.stableSince = Date.now();
    auto.loadedAt = Date.now();
    auto.samples = 0;
    auto.switching = false;
    auto.blocked = false;

    const seekAfterLoad = info.hls ? 0 : info.start_ms / 1000;
    const onLoaded = () => {
      if (seekAfterLoad > 0) video.currentTime = seekAfterLoad;
      void video.play().catch((e: unknown) => {
        setPlaying(false);
        // Autoplay refused: the stream waits for the user, not for the network.
        if (e instanceof DOMException && e.name === "NotAllowedError") auto.blocked = true;
      });
    };
    video.addEventListener("loadedmetadata", onLoaded, { once: true });

    if (info.hls && Hls.isSupported()) {
      const hls = new Hls({ startPosition: 0, maxBufferLength: 60, backBufferLength: 120 });
      hls.on(Hls.Events.FRAG_LOADED, () => {
        autoRef.current.samples += 1;
      });
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          else if (timeRef.current > 0 && !resumed.current) {
            // The server dropped the session (a long pause, a restart): a new one takes
            // over where this one was. Once until it plays again, or a real failure would loop.
            resumed.current = true;
            void startRef.current({
              startMs: timeRef.current,
              audio: info.audio_index,
              subtitle: info.subtitle ?? null,
            });
          } else setError(t("player.error"));
        }
      });
      hls.loadSource(info.url);
      hls.attachMedia(video);
      hlsRef.current = hls;
    } else {
      video.src = info.url;
    }
    return () => video.removeEventListener("loadedmetadata", onLoaded);
  }, [info, t]);

  // A downloaded copy holds every audio track (D40): listed once the file is loaded.
  useEffect(() => {
    const video = videoRef.current;
    localAudio.current = [];
    if (!video || !local) return;
    const read = () => {
      const tracks = elementAudioTracks(video);
      if (!tracks || tracks.length < 2) return;
      localAudio.current = Array.from(tracks, (a) => ({
        language: a.language || null,
        // ffmpeg's default handler name says nothing.
        title: a.label && a.label !== "SoundHandler" ? a.label : null,
      }));
      setInfo((current) =>
        current?.url === local.url
          ? { ...current, ...localAudioMenu(local, localAudio.current, undefined) }
          : current,
      );
    };
    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) read();
    video.addEventListener("loadedmetadata", read);
    return () => video.removeEventListener("loadedmetadata", read);
  }, [local]);

  // Switching one of them doesn't reload anything.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !info || !local || info.url !== local.url) return;
    const tracks = elementAudioTracks(video);
    if (!tracks || tracks.length < 2) return;
    for (let i = 0; i < tracks.length; i++) tracks[i].enabled = i === info.audio_index;
  }, [info, local]);

  // ---- Automatic quality ----------------------------------------------------------------
  // Stalls and throughput of the current stream; reset when a new one loads.
  const autoRef = useRef({
    started: false,
    stalls: [] as number[],
    stallingSince: null as number | null,
    stableSince: Date.now(),
    lastUpAt: 0,
    failedUps: 0,
    lastSeekAt: 0,
    loadedAt: Date.now(),
    samples: 0,
    switching: false,
    blocked: false,
  });

  const onWaiting = () => {
    setWaiting(true);
    const video = videoRef.current;
    const auto = autoRef.current;
    const now = Date.now();
    if (
      !auto.started ||
      !video ||
      video.seeking ||
      now - auto.lastSeekAt < SEEK_GRACE_MS ||
      auto.stallingSince !== null
    )
      return;
    auto.stallingSince = now;
    auto.stalls.push(now);
  };

  const onPlaying = () => {
    setWaiting(false);
    const auto = autoRef.current;
    auto.started = true;
    auto.blocked = false;
    // It plays: a later loss of the session may ask for a new one again.
    resumed.current = false;
    if (auto.stallingSince !== null) {
      auto.stallingSince = null;
      auto.stableSince = Date.now();
    }
  };

  useEffect(() => {
    if (qualityMode !== "auto" || local || !info || error) return;
    const timer = setInterval(() => {
      const video = videoRef.current;
      const auto = autoRef.current;
      const current = infoRef.current;
      if (!video || !current || auto.switching || auto.blocked) return;
      if (auto.started && video.paused && auto.stallingSince === null) return;
      const hls = hlsRef.current;
      const now = Date.now();
      const next = autoStep({
        current: current.quality,
        options: current.qualities,
        estimateKbps: hls && auto.samples >= MIN_SAMPLES ? hls.bandwidthEstimate / 1000 : null,
        stalls: auto.stalls,
        stallingSince: auto.stallingSince,
        loadingSince: auto.started ? null : auto.loadedAt,
        now,
        stableSince: auto.stableSince,
        lastUpAt: auto.lastUpAt,
        failedUps: auto.failedUps,
      });
      if (!next || next === current.quality) return;
      auto.switching = true;
      if (LEVELS.indexOf(next) < LEVELS.indexOf(current.quality)) auto.lastUpAt = now;
      // Down soon after going up: that step failed, the next attempt waits longer.
      else if (auto.lastUpAt && now - auto.lastUpAt < UP_PROBATION_MS) auto.failedUps += 1;
      saveAutoLevel(next);
      void start({
        startMs: timeRef.current,
        audio: current.audio_index,
        subtitle: current.subtitle ?? null,
        quality: next,
      });
    }, AUTO_EVERY_MS);
    return () => clearInterval(timer);
  }, [qualityMode, local, info, error, start]);

  // Another file: tracks are picked again from the preferences (indexes differ per file).
  const chooseVersion = (version: number) => {
    setPanel(null);
    const current = infoRef.current;
    if (!current || version === current.media_file_id) return;
    void start({ startMs: timeRef.current, quality: current.quality, version });
  };

  const chooseQuality = (mode: QualityMode) => {
    setPanel(null);
    setQualityMode(mode);
    saveQualityMode(mode);
    const current = infoRef.current;
    if (!current) return;
    // Auto carries on from the current stream.
    if (mode === "auto") {
      saveAutoLevel(current.quality);
      return;
    }
    if (mode === current.quality) return;
    void start({
      startMs: timeRef.current,
      audio: current.audio_index,
      subtitle: current.subtitle ?? null,
      quality: mode,
    });
  };

  // Subtitles are drawn by us (consistent look, above the controls): the track is
  // kept "hidden" and its active cues are mirrored into state.
  useEffect(() => {
    const video = videoRef.current;
    setCue(null);
    if (!video || !info?.subtitle_url) return;
    const attach = () => {
      const track = video.textTracks[0];
      if (!track) return undefined;
      track.mode = "hidden";
      const onCue = () => {
        const cues = track.activeCues ? [...track.activeCues] : [];
        const text = cues
          .map((c) => (c as VTTCue).text.replace(/<[^>]+>/g, ""))
          .join("\n")
          .trim();
        setCue(text || null);
      };
      track.addEventListener("cuechange", onCue);
      return () => track.removeEventListener("cuechange", onCue);
    };
    let detach = attach();
    const onAdd = () => {
      detach?.();
      detach = attach();
    };
    // WebKit (Safari, every iPad browser) shows a `default` track by itself once loaded,
    // over ours: the subtitles came twice, the second under the controls.
    const onChange = () => {
      const track = video.textTracks[0];
      if (track?.mode === "showing" && !nativeFullscreen(video)) track.mode = "hidden";
    };
    video.textTracks.addEventListener("addtrack", onAdd);
    video.textTracks.addEventListener("change", onChange);
    return () => {
      detach?.();
      video.textTracks.removeEventListener("addtrack", onAdd);
      video.textTracks.removeEventListener("change", onChange);
    };
  }, [info?.subtitle_url]);

  // Clean up on exit: stop the transcode and save the position.
  useEffect(() => {
    return () => {
      // An answer still on its way is dropped, and its session stopped, by `start`.
      startSeq.current += 1;
      hlsRef.current?.destroy();
      const last = infoRef.current;
      const position = Math.round(timeRef.current);
      if (localRef.current) {
        if (position > 0)
          void desktop?.reportProgress({
            kind,
            id,
            positionMs: position,
            played: isPlayed(position, last?.duration_ms),
          });
        invalidateLibrary(qc);
        return;
      }
      // Nothing played (still loading, or it failed): the saved position stays.
      const saved =
        position > 0
          ? fetch("/api/progress", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ kind, id, position_ms: position }),
              keepalive: true,
            })
          : Promise.resolve();
      // Once saved: the pages behind must not read the position from before.
      void saved.catch(() => {}).finally(() => invalidateLibrary(qc));
      if (last?.session_id) {
        void fetch("/api/playback/stop", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ session_id: last.session_id }),
          keepalive: true,
        });
      }
    };
  }, [kind, id, qc]);

  // ---- Progress --------------------------------------------------------------------------
  const report = useCallback(() => {
    if (timeRef.current <= 0) return;
    if (localRef.current) {
      const position = Math.round(timeRef.current);
      void desktop?.reportProgress({
        kind,
        id,
        positionMs: position,
        played: isPlayed(position, infoRef.current?.duration_ms),
      });
      return;
    }
    void api.POST("/api/progress", {
      body: { kind, id, position_ms: Math.round(timeRef.current) },
    });
  }, [kind, id]);

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(report, PROGRESS_EVERY_MS);
    return () => clearInterval(timer);
  }, [playing, report]);

  // ---- Video events ----------------------------------------------------------------------
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = volume;
    video.muted = muted;
  }, [volume, muted]);

  const onTimeUpdate = () => {
    const video = videoRef.current;
    if (!video) return;
    setTime(offset + video.currentTime * 1000);
    const b = video.buffered;
    if (b.length) setBufferedEnd(offset + b.end(b.length - 1) * 1000);
  };

  const goNext = useCallback(() => {
    if (info?.next_episode_id)
      void navigate({
        to: offlineRoute ? "/offline/watch/$kind/$id" : "/watch/$kind/$id",
        params: { kind: "episode", id: String(info.next_episode_id) },
        replace: true,
      });
  }, [info, navigate, offlineRoute]);

  const onEnded = () => {
    setPlaying(false);
    report();
    if (info?.next_episode_id) setCountdown(NEXT_COUNTDOWN_S);
  };

  useEffect(() => {
    if (countdown === null) return;
    if (countdown <= 0) {
      setCountdown(null);
      goNext();
      return;
    }
    const timer = setTimeout(() => setCountdown((c) => (c === null ? null : c - 1)), 1000);
    return () => clearTimeout(timer);
  }, [countdown, goNext]);

  // ---- Commands --------------------------------------------------------------------------
  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play();
    else video.pause();
  }, []);

  const seekTo = useCallback(
    (targetMs: number) => {
      const video = videoRef.current;
      const current = infoRef.current;
      if (!video || !current) return;
      const target = Math.max(0, Math.min(targetMs, (current.duration_ms ?? targetMs) - 500));
      setTime(target);
      autoRef.current.lastSeekAt = Date.now();
      if (!current.hls) {
        video.currentTime = target / 1000;
        return;
      }
      // HLS: seek inside what's produced, otherwise restart the transcode there.
      const relative = (target - current.start_ms) / 1000;
      const produced = video.seekable.length ? video.seekable.end(video.seekable.length - 1) : 0;
      if (relative >= 0 && relative <= produced) video.currentTime = relative;
      else
        void start({
          startMs: target,
          audio: current.audio_index,
          subtitle: current.subtitle ?? null,
        });
    },
    [start],
  );

  const toggleFullscreen = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    if (isFullscreen(document, videoRef.current)) exitFullscreen(document, videoRef.current);
    else enterFullscreen(container, videoRef.current);
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    const container = containerRef.current;
    if (container) setFullscreenAvailable(canFullscreen(container, video));
    const onChange = () => {
      setFullscreen(isFullscreen(document, video));
      // iPhone: the system player hides our subtitles, so it draws the track itself.
      const track = video?.textTracks[0];
      if (track) track.mode = nativeFullscreen(video) ? "showing" : "hidden";
    };
    return onFullscreenChange(document, video, onChange);
  }, []);

  const back = useCallback(() => {
    exitFullscreen(document, videoRef.current);
    router.history.back();
  }, [router]);

  // A menu closed from inside (a choice, Escape, Tab, a click beside it): the focus goes
  // back to the button that opened it, not to the page's start.
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const tracksButton = useRef<HTMLButtonElement>(null);
  const qualityButton = useRef<HTMLButtonElement>(null);
  const openPanel = useRef(panel);
  useEffect(() => {
    const was = openPanel.current;
    openPanel.current = panel;
    if (!was || panel === was) return;
    const active = document.activeElement as HTMLElement | null;
    const inMenu =
      !active ||
      active === document.body ||
      !!menuRef.current?.contains(active) ||
      active.hasAttribute("data-menu-backdrop");
    if (inMenu) (was === "tracks" ? tracksButton : qualityButton).current?.focus();
  }, [panel]);

  const changeTracks = (
    audio: number | null | undefined,
    subtitleId: string | null | undefined,
  ) => {
    setPanel(null);
    void start({ startMs: timeRef.current, audio, subtitle: subtitleId ?? null, remember: true });
  };

  // Keyboard shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Any key shows the controls: Tab must not land on something invisible.
      poke();
      if (e.target instanceof HTMLInputElement) return;
      // The browser's own shortcuts (find, back) stay the browser's.
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // Space and Enter on a focused control press that control.
      if (e.target instanceof HTMLButtonElement && (e.key === " " || e.key === "Enter")) return;
      switch (e.key) {
        case " ":
        case "k":
          togglePlay();
          break;
        case "ArrowLeft":
          seekTo(timeRef.current - 10_000);
          break;
        case "ArrowRight":
          seekTo(timeRef.current + 10_000);
          break;
        case "ArrowUp":
          setVolume((v) => Math.min(1, v + 0.1));
          break;
        case "ArrowDown":
          setVolume((v) => Math.max(0, v - 0.1));
          break;
        case "f":
          toggleFullscreen();
          break;
        case "m":
          setMuted((m) => !m);
          break;
        case "Escape":
          if (panel) setPanel(null);
          else if (!isFullscreen(document, videoRef.current)) back();
          break;
        default:
          return;
      }
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Auto-hide controls while playing.
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const poke = useCallback(() => {
    setControlsVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setControlsVisible(false), 3000);
  }, []);
  const showControls = controlsVisible || !playing || panel || !!error;

  useEffect(() => {
    try {
      localStorage.setItem("bv.volume", String(volume));
    } catch {
      // ignore
    }
  }, [volume]);

  const remainingNext = info?.next_episode_id && duration > 0 && duration - time < 120_000;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: pointer movement only reveals the controls
    <div
      ref={containerRef}
      className={cx(
        "fixed inset-0 z-50 select-none bg-black",
        showControls ? "cursor-default" : "cursor-none",
      )}
      onMouseMove={poke}
      onTouchStart={poke}
    >
      {/* biome-ignore lint/a11y/useMediaCaption: subtitles come from the server as a <track> when chosen */}
      <video
        ref={videoRef}
        className="size-full"
        playsInline
        crossOrigin="anonymous"
        onPointerDown={(e) => {
          touchRef.current = e.pointerType === "touch";
        }}
        onClick={(e) => {
          if (!touchRef.current) {
            togglePlay();
            return;
          }
          const rect = e.currentTarget.getBoundingClientRect();
          const x = (e.clientX - rect.left) / (rect.width || 1);
          const side = x < 1 / 3 ? "left" : x > 2 / 3 ? "right" : null;
          const now = Date.now();
          const last = lastTap.current;
          if (side && last.side === side && now - last.at < 350) {
            seekTo(timeRef.current + (side === "left" ? -10_000 : 10_000));
            setSeekFlash((f) => ({
              side,
              total: (f && f.side === side && last.seeking ? f.total : 0) + 10,
            }));
            if (flashTimer.current) clearTimeout(flashTimer.current);
            flashTimer.current = setTimeout(() => setSeekFlash(null), 700);
            lastTap.current = { at: now, side, seeking: true };
            return;
          }
          lastTap.current = { at: now, side, seeking: false };
          poke();
        }}
        onDoubleClick={() => {
          if (!touchRef.current) toggleFullscreen();
        }}
        onPlay={() => {
          setPlaying(true);
          poke();
        }}
        onPause={() => {
          setPlaying(false);
          report();
        }}
        onWaiting={onWaiting}
        onPlaying={onPlaying}
        onSeeking={() => {
          autoRef.current.lastSeekAt = Date.now();
        }}
        onCanPlay={() => setWaiting(false)}
        onTimeUpdate={onTimeUpdate}
        onEnded={onEnded}
        // Direct play and Safari's own HLS: hls.js reports its errors itself.
        onError={() => {
          if (!hlsRef.current) setError(t("player.error"));
        }}
      >
        {info?.subtitle_url ? (
          <track key={info.subtitle_url} kind="subtitles" src={info.subtitle_url} default />
        ) : null}
      </video>

      {seekFlash ? (
        <div
          data-testid="seek-flash"
          className={cx(
            "pointer-events-none absolute inset-y-0 flex w-1/3 items-center justify-center",
            seekFlash.side === "left" ? "left-0" : "right-0",
          )}
        >
          <span className="flex items-center gap-2 rounded-full bg-black/60 px-4 py-2 text-sm font-semibold">
            {seekFlash.side === "left" ? (
              <RotateCcw className="size-4" />
            ) : (
              <RotateCw className="size-4" />
            )}
            {seekFlash.side === "left" ? "−" : "+"}
            {seekFlash.total} s
          </span>
        </div>
      ) : null}

      <AnimatePresence>
        {cue ? (
          <motion.div
            key={cue}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            className={cx(
              "pointer-events-none absolute inset-x-0 flex justify-center px-6 transition-[bottom] duration-300",
              showControls ? "bottom-36" : "bottom-[7%]",
            )}
          >
            <p className="max-w-4xl whitespace-pre-line rounded-lg bg-black/55 px-4 py-1.5 text-center text-[clamp(1rem,2.4vw,2rem)] font-medium leading-snug text-white [text-shadow:0_2px_6px_rgba(0,0,0,0.9)]">
              {cue}
            </p>
          </motion.div>
        ) : null}
      </AnimatePresence>

      <AnimatePresence>
        {waiting && !error ? (
          <motion.div
            className="pointer-events-none absolute inset-0 flex items-center justify-center"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
          >
            <Spinner className="size-14 border-[3px] text-accent" />
          </motion.div>
        ) : null}
      </AnimatePresence>

      {error ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 text-center">
          <p className="max-w-md text-lg">{error}</p>
          <button
            type="button"
            onClick={() => {
              // The same URL may come back: it has to load again.
              loadedUrl.current = null;
              void start({
                startMs: time,
                audio: info?.audio_index,
                subtitle: info ? (info.subtitle ?? null) : undefined,
              });
            }}
            className="cursor-pointer rounded-full bg-accent px-5 py-2 font-semibold text-accent-ink"
          >
            {t("player.retry")}
          </button>
        </div>
      ) : null}

      {/* Hidden, the controls stay in the page: unmounting them would drop the keyboard focus. */}
      <motion.div
        className={cx(
          "pointer-events-none absolute inset-0 flex flex-col justify-between",
          showControls ? "*:pointer-events-auto" : "",
        )}
        initial={false}
        animate={{ opacity: showControls ? 1 : 0 }}
        transition={{ duration: 0.25 }}
        onFocus={poke}
      >
        <div className="flex items-center gap-3 bg-gradient-to-b from-black/80 to-transparent px-4 pb-16 pt-4 sm:px-8">
          <IconButton label={t("common.back")} onClick={back}>
            <ArrowLeft className="size-6" />
          </IconButton>
          <div className="min-w-0">
            <p className="truncate text-lg font-semibold">{title}</p>
            {subtitle ? <p className="truncate text-sm text-muted">{subtitle}</p> : null}
          </div>
        </div>

        <div className="bg-gradient-to-t from-black/90 via-black/50 to-transparent px-4 pb-5 pt-20 sm:px-8">
          <SeekBar
            time={time}
            duration={duration}
            buffered={bufferedEnd}
            offset={offset}
            thumbnails={thumbnails}
            onSeek={seekTo}
          />
          <div className="mt-3 flex items-center gap-1 sm:gap-2">
            <IconButton
              label={playing ? t("player.pause") : t("player.play")}
              onClick={togglePlay}
              className="size-12"
            >
              {playing ? (
                <Pause className="size-7" fill="currentColor" />
              ) : (
                <Play className="size-7" fill="currentColor" />
              )}
            </IconButton>
            <IconButton label={t("player.back10")} onClick={() => seekTo(time - 10_000)}>
              <RotateCcw className="size-5" />
            </IconButton>
            <IconButton label={t("player.forward10")} onClick={() => seekTo(time + 10_000)}>
              <RotateCw className="size-5" />
            </IconButton>
            <VolumeControl
              volume={muted ? 0 : volume}
              onChange={(v) => {
                setMuted(false);
                setVolume(v);
              }}
              onToggleMute={() => setMuted((m) => !m)}
            />
            <span className="ml-2 font-mono text-sm tabular-nums text-fg/80">
              {formatClock(time / 1000)}{" "}
              <span className="text-faint">/ {formatClock(duration / 1000)}</span>
            </span>
            <div className="ml-auto flex items-center gap-1 sm:gap-2">
              {info?.next_episode_id ? (
                <motion.button
                  type="button"
                  onClick={goNext}
                  animate={remainingNext ? { scale: [1, 1.06, 1] } : {}}
                  transition={{
                    repeat: remainingNext ? Number.POSITIVE_INFINITY : 0,
                    duration: 1.6,
                  }}
                  className={cx(
                    "flex cursor-pointer items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold transition",
                    remainingNext ? "bg-accent text-accent-ink" : "hover:bg-white/10",
                  )}
                >
                  <SkipForward className="size-4" fill="currentColor" />
                  <span className="hidden sm:inline">{t("player.nextEpisode")}</span>
                </motion.button>
              ) : null}
              <IconButton
                ref={tracksButton}
                label={t("player.tracks")}
                aria-haspopup="menu"
                aria-expanded={panel === "tracks" && !!info}
                aria-controls={panel === "tracks" && info ? menuId : undefined}
                onClick={() => setPanel((p) => (p === "tracks" ? null : "tracks"))}
                className={panel === "tracks" ? "bg-white/15" : ""}
              >
                <Subtitles className="size-5" />
              </IconButton>
              {info && !local ? (
                <IconButton
                  ref={qualityButton}
                  label={t("player.quality")}
                  aria-haspopup="menu"
                  aria-expanded={panel === "quality"}
                  aria-controls={panel === "quality" ? menuId : undefined}
                  onClick={() => setPanel((p) => (p === "quality" ? null : "quality"))}
                  className={panel === "quality" ? "bg-white/15" : ""}
                >
                  <Settings className="size-5" />
                </IconButton>
              ) : null}
              {fullscreenAvailable ? (
                <IconButton label={t("player.fullscreen")} onClick={toggleFullscreen}>
                  {fullscreen ? <Minimize className="size-5" /> : <Maximize className="size-5" />}
                </IconButton>
              ) : null}
            </div>
          </div>
        </div>
      </motion.div>

      <AnimatePresence>
        {panel === "tracks" && info ? (
          <TracksPanel
            key="tracks"
            id={menuId}
            menuRef={menuRef}
            info={info}
            language={i18n.language}
            onClose={() => setPanel(null)}
            onChange={changeTracks}
          />
        ) : null}
        {panel === "quality" && info ? (
          <QualityPanel
            key="quality"
            id={menuId}
            menuRef={menuRef}
            info={info}
            mode={qualityMode}
            language={i18n.language}
            onClose={() => setPanel(null)}
            onChange={chooseQuality}
            onVersion={chooseVersion}
          />
        ) : null}
      </AnimatePresence>

      <AnimatePresence>
        {countdown !== null ? (
          <NextUpOverlay
            seconds={countdown}
            onPlay={() => {
              setCountdown(null);
              goNext();
            }}
            onCancel={() => setCountdown(null)}
          />
        ) : null}
      </AnimatePresence>
    </div>
  );
}

function SeekBar({
  time,
  duration,
  buffered,
  offset,
  thumbnails,
  onSeek,
}: {
  time: number;
  duration: number;
  buffered: number;
  offset: number;
  thumbnails?: Schemas["TrickplayInfo"];
  onSeek: (ms: number) => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const ratioAt = (clientX: number) => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return 0;
    return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  };
  const pct = (ms: number) =>
    duration > 0 ? `${(Math.min(ms, duration) / duration) * 100}%` : "0%";
  const shown = drag ?? time;
  return (
    <div
      ref={ref}
      role="slider"
      // Focused, ← and → seek through the page's shortcuts; Home and End are handled here.
      tabIndex={0}
      aria-label={t("player.seek")}
      aria-valuemin={0}
      aria-valuemax={duration}
      aria-valuenow={Math.round(shown)}
      aria-valuetext={t("player.seekPosition", {
        time: formatClock(shown / 1000),
        duration: formatClock(duration / 1000),
      })}
      // touch-none: a drag on the bar must seek, not scroll or be taken over by the browser.
      className="group relative flex h-5 cursor-pointer touch-none items-center rounded-full"
      onKeyDown={(e) => {
        if (e.key === "Home") onSeek(0);
        else if (e.key === "End") onSeek(duration);
        else return;
        e.preventDefault();
      }}
      onPointerMove={(e) => {
        const r = ratioAt(e.clientX);
        setHover(r * duration);
        if (drag !== null) setDrag(r * duration);
      }}
      onPointerLeave={() => setHover(null)}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId);
        setDrag(ratioAt(e.clientX) * duration);
      }}
      onPointerUp={(e) => {
        // A release with no drag under way (cancelled, or started elsewhere) seeks nowhere.
        if (drag === null) return;
        const target = ratioAt(e.clientX) * duration;
        setDrag(null);
        onSeek(target);
      }}
      onPointerCancel={() => setDrag(null)}
    >
      <div className="relative h-1 w-full overflow-hidden rounded-full bg-white/20 transition-all group-hover:h-1.5">
        {offset > 0 ? (
          <div className="absolute inset-y-0 left-0 bg-white/5" style={{ width: pct(offset) }} />
        ) : null}
        <div
          className="absolute inset-y-0 bg-white/35"
          style={{ left: pct(offset), width: `calc(${pct(buffered)} - ${pct(offset)})` }}
        />
        <div className="absolute inset-y-0 left-0 bg-accent" style={{ width: pct(shown) }} />
      </div>
      <div
        className="absolute size-3.5 -translate-x-1/2 scale-0 rounded-full bg-accent shadow-lg transition-transform group-hover:scale-100 group-focus-visible:scale-100"
        style={{ left: pct(shown) }}
      />
      {hover !== null && thumbnails ? (
        <Thumbnail info={thumbnails} at={hover} left={pct(hover)} />
      ) : hover !== null ? (
        <div
          className="absolute -top-9 -translate-x-1/2 rounded-md bg-black/85 px-2 py-1 font-mono text-xs tabular-nums"
          style={{ left: pct(hover) }}
        >
          {formatClock(hover / 1000)}
        </div>
      ) : null}
    </div>
  );
}

/** Shown size of a timeline thumbnail, px. */
const THUMB_WIDTH = 192;

/** The picture at `at` ms over the seek bar, with its time; kept inside the bar's ends. */
function Thumbnail({
  info,
  at,
  left,
}: {
  info: Schemas["TrickplayInfo"];
  at: number;
  left: string;
}) {
  const n = Math.min(info.count - 1, Math.max(0, Math.floor(at / info.interval_ms)));
  const perSheet = info.columns * info.rows;
  const sheet = info.sheets[Math.floor(n / perSheet)];
  const cell = n % perSheet;
  const scale = THUMB_WIDTH / info.width;
  const height = info.height * scale;
  return (
    <div
      data-testid="seek-thumbnail"
      className="pointer-events-none absolute bottom-6 -translate-x-1/2 overflow-hidden rounded-lg border border-white/15 bg-black shadow-2xl"
      style={{
        left: `clamp(${THUMB_WIDTH / 2}px, ${left}, calc(100% - ${THUMB_WIDTH / 2}px))`,
        width: THUMB_WIDTH,
      }}
    >
      <div
        style={{
          height,
          backgroundImage: sheet ? `url("${sheet}")` : undefined,
          backgroundSize: `${info.columns * THUMB_WIDTH}px ${info.rows * height}px`,
          backgroundPosition: `-${(cell % info.columns) * THUMB_WIDTH}px -${Math.floor(cell / info.columns) * height}px`,
        }}
      />
      <div className="bg-black/85 py-1 text-center font-mono text-xs tabular-nums">
        {formatClock(at / 1000)}
      </div>
    </div>
  );
}

function VolumeControl({
  volume,
  onChange,
  onToggleMute,
}: {
  volume: number;
  onChange: (v: number) => void;
  onToggleMute: () => void;
}) {
  const { t } = useTranslation();
  const Icon = volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;
  return (
    <div className="group/vol flex items-center">
      <IconButton label={t("player.mute")} onClick={onToggleMute}>
        <Icon className="size-5" />
      </IconButton>
      <input
        type="range"
        min={0}
        max={1}
        step={0.05}
        value={volume}
        aria-label={t("player.volume")}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-0 cursor-pointer accent-[var(--color-accent)] opacity-0 transition-all duration-300 group-hover/vol:w-24 group-hover/vol:opacity-100 focus:w-24 focus:opacity-100"
      />
    </div>
  );
}

function kindLabel(t: TFunction, kind: Schemas["TrackKind"]) {
  return kind === "normal" ? null : t(`player.kind.${kind}`);
}

function TracksPanel({
  id,
  menuRef,
  info,
  language,
  onChange,
  onClose,
}: {
  id: string;
  menuRef: RefObject<HTMLDivElement | null>;
  info: Info;
  language: string;
  onChange: (audio: number | null | undefined, subtitle: string | null) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  return (
    <PlayerMenu
      id={id}
      label={t("player.tracks")}
      menuRef={menuRef}
      onClose={onClose}
      className="grid w-[min(36rem,calc(100vw-2rem))] grid-cols-2 gap-6"
    >
      <TrackColumn title={t("player.audio")}>
        {info.audio_tracks.map((a) => (
          <TrackOption
            key={a.index}
            selected={info.audio_index === a.index}
            onClick={() => onChange(a.index, info.subtitle ?? null)}
            label={languageName(a.language, language) ?? t("player.unknownLanguage")}
            detail={[
              kindLabel(t, a.kind),
              a.title,
              a.channels && a.channels > 2
                ? `${a.channels === 6 ? "5.1" : a.channels === 8 ? "7.1" : `${a.channels}ch`}`
                : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
        ))}
      </TrackColumn>
      <TrackColumn title={t("player.subtitles")}>
        <TrackOption
          selected={!info.subtitle}
          onClick={() => onChange(info.audio_index, null)}
          label={t("player.off")}
        />
        {info.subtitles.map((s) => (
          <TrackOption
            key={s.id}
            selected={info.subtitle === s.id}
            onClick={() => onChange(info.audio_index, s.id)}
            label={languageName(s.language, language) ?? t("player.unknownLanguage")}
            detail={[
              kindLabel(t, s.kind),
              s.external ? t("player.external") : null,
              s.text ? null : t("player.burned"),
            ]
              .filter(Boolean)
              .join(" · ")}
          />
        ))}
      </TrackColumn>
    </PlayerMenu>
  );
}

function qualityDetail(t: TFunction, option: QualityOption | undefined, language: string) {
  if (!option) return undefined;
  const height = option.height ? `${option.height}p` : null;
  if (option.original) return [t("player.original"), height].filter(Boolean).join(" · ");
  const rate = option.bitrate_kbps
    ? `${new Intl.NumberFormat(language, { maximumFractionDigits: 1 }).format(option.bitrate_kbps / 1000)} Mbit/s`
    : null;
  return [height, rate].filter(Boolean).join(" · ");
}

function QualityPanel({
  id,
  menuRef,
  info,
  mode,
  language,
  onChange,
  onVersion,
  onClose,
}: {
  id: string;
  menuRef: RefObject<HTMLDivElement | null>;
  info: Info;
  mode: QualityMode;
  language: string;
  onChange: (mode: QualityMode) => void;
  onVersion: (mediaFileId: number) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const option = (q: Quality) => info.qualities.find((o) => o.quality === q);
  const versions = info.versions.length > 1 ? info.versions : [];
  return (
    <PlayerMenu
      id={id}
      label={t("player.quality")}
      menuRef={menuRef}
      onClose={onClose}
      className={
        versions.length
          ? "grid w-[min(36rem,calc(100vw-2rem))] gap-6 sm:grid-cols-2"
          : "w-[min(18rem,calc(100vw-2rem))]"
      }
    >
      {versions.length ? (
        <TrackColumn title={t("player.version")}>
          {versions.map((v) => (
            <TrackOption
              key={v.id}
              selected={info.media_file_id === v.id}
              onClick={() => onVersion(v.id)}
              label={v.label}
              detail={[
                formatBytes(v.size_bytes, language),
                v.audio_languages
                  .map((l) => languageName(l, language))
                  .filter(Boolean)
                  .join(", "),
                v.default ? t("player.defaultVersion") : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              title={v.file_name}
            />
          ))}
        </TrackColumn>
      ) : null}
      <TrackColumn title={t("player.quality")}>
        <TrackOption
          selected={mode === "auto"}
          onClick={() => onChange("auto")}
          label={`${t("player.qualityLevel.auto")} (${t(`player.qualityLevel.${info.quality}`)})`}
          detail={qualityDetail(t, option(info.quality), language)}
        />
        {LEVELS.map((q) => (
          <TrackOption
            key={q}
            selected={mode === q}
            onClick={() => onChange(q)}
            label={t(`player.qualityLevel.${q}`)}
            detail={qualityDetail(t, option(q), language)}
          />
        ))}
      </TrackColumn>
    </PlayerMenu>
  );
}

/**
 * A player menu (tracks, quality): a WAI-ARIA menu of radio options in labelled columns.
 * It opens on the chosen option; arrows move, Escape and Tab close it. The keys it uses
 * stay its own: the player's shortcuts (seek, volume, back) don't see them.
 */
function PlayerMenu({
  id,
  label,
  menuRef,
  onClose,
  className,
  children,
}: {
  id: string;
  label: string;
  menuRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  className: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const options = () => [
    ...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"]') ?? []),
  ];
  const entries = (items: HTMLElement[]): MenuEntry[] => {
    const groups = [...(menuRef.current?.querySelectorAll("fieldset") ?? [])];
    return items.map((item) => ({
      group: groups.indexOf(item.closest("fieldset") as HTMLFieldSetElement),
      checked: item.getAttribute("aria-checked") === "true",
    }));
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: on opening only
  useEffect(() => {
    const items = options();
    const start = menuStart(entries(items));
    if (start !== null) items[start]?.focus({ preventScroll: true });
  }, []);

  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        data-menu-backdrop
        aria-label={t("common.close")}
        className="absolute inset-0 cursor-default"
        onClick={onClose}
      />
      <motion.div
        ref={menuRef}
        id={id}
        role="menu"
        aria-label={label}
        aria-orientation="vertical"
        initial={{ opacity: 0, y: 16, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 12, scale: 0.98 }}
        transition={{ type: "spring", duration: 0.35, bounce: 0.15 }}
        onKeyDown={(e) => {
          if (e.key === "Escape" || e.key === "Tab") {
            onClose();
          } else {
            const items = options();
            const next = menuMove(
              e.key,
              items.indexOf(document.activeElement as HTMLElement),
              entries(items),
            );
            if (next === null) return;
            items[next]?.focus();
          }
          e.preventDefault();
          e.stopPropagation();
        }}
        className={cx(
          "absolute bottom-28 right-4 max-h-[60vh] overflow-y-auto rounded-2xl border border-white/10 bg-black/85 p-5 shadow-2xl backdrop-blur-xl sm:right-8",
          className,
        )}
      >
        {children}
      </motion.div>
    </>
  );
}

function TrackColumn({ title, children }: { title: string; children: ReactNode }) {
  const titleId = useId();
  return (
    // A fieldset is a group: the options of one column (audio, subtitles, quality).
    <fieldset aria-labelledby={titleId} className="m-0 min-w-0 border-0 p-0">
      <p id={titleId} className="mb-2 text-xs font-semibold uppercase tracking-wider text-faint">
        {title}
      </p>
      <div className="flex flex-col">{children}</div>
    </fieldset>
  );
}

function TrackOption({
  selected,
  label,
  detail,
  title,
  onClick,
}: {
  selected: boolean;
  label: string;
  detail?: string;
  title?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      tabIndex={-1}
      title={title}
      onClick={onClick}
      className={cx(
        "flex cursor-pointer items-start gap-2 rounded-lg px-2 py-2 text-left text-sm outline-none transition-colors hover:bg-white/10 focus-visible:bg-white/15 focus-visible:ring-2 focus-visible:ring-accent/70",
        selected ? "text-fg" : "text-muted",
      )}
    >
      <Check
        className={cx("mt-0.5 size-4 shrink-0 text-accent", selected ? "opacity-100" : "opacity-0")}
      />
      <span>
        <span className={selected ? "font-semibold" : ""}>{label}</span>
        {detail ? <span className="block text-xs text-faint">{detail}</span> : null}
      </span>
    </button>
  );
}

function NextUpOverlay({
  seconds,
  onPlay,
  onCancel,
}: {
  seconds: number;
  onPlay: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const radius = 22;
  const circumference = 2 * Math.PI * radius;
  return (
    <motion.div
      initial={{ opacity: 0, x: 40 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: 40 }}
      className="absolute bottom-32 right-4 flex items-center gap-4 rounded-2xl border border-white/10 bg-black/85 p-4 shadow-2xl backdrop-blur-xl sm:right-8"
    >
      <button
        type="button"
        onClick={onPlay}
        className="relative flex size-14 cursor-pointer items-center justify-center"
        aria-label={t("player.nextEpisode")}
      >
        <svg viewBox="0 0 52 52" aria-hidden="true" className="absolute inset-0 -rotate-90">
          <circle
            cx="26"
            cy="26"
            r={radius}
            fill="none"
            stroke="rgb(255 255 255 / 0.15)"
            strokeWidth="3"
          />
          <motion.circle
            cx="26"
            cy="26"
            r={radius}
            fill="none"
            stroke="var(--color-accent)"
            strokeWidth="3"
            strokeLinecap="round"
            strokeDasharray={circumference}
            animate={{ strokeDashoffset: circumference * (seconds / NEXT_COUNTDOWN_S) }}
            transition={{ duration: 1, ease: "linear" }}
          />
        </svg>
        <SkipForward className="size-5" fill="currentColor" />
      </button>
      <div>
        <p className="font-semibold">{t("player.nextEpisode")}</p>
        <p className="text-sm text-muted">{t("player.nextIn", { seconds })}</p>
      </div>
      <button
        type="button"
        onClick={onCancel}
        className="ml-2 cursor-pointer rounded-full px-3 py-1.5 text-sm text-muted transition hover:bg-white/10 hover:text-fg"
      >
        {t("common.cancel")}
      </button>
    </motion.div>
  );
}
