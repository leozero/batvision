import { formatBytes } from "@batvision/core/bytes";
import { episodeCode, formatClock, languageName, sameLanguage } from "@batvision/core/format";
import { defaultSubtitle, trackLanguage } from "@batvision/core/languages";
import { type Cue, cueAt, parseWebVtt } from "@batvision/core/subtitles";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { File } from "expo-file-system";
import { Image } from "expo-image";
import { useKeepAwake } from "expo-keep-awake";
import * as NavigationBar from "expo-navigation-bar";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import * as ScreenOrientation from "expo-screen-orientation";
import { StatusBar } from "expo-status-bar";
import {
  ArrowLeft,
  Languages,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Settings2,
  SkipForward,
} from "lucide-react-native";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Animated,
  BackHandler,
  Easing,
  Modal,
  Platform,
  ScrollView,
  Text,
  TVFocusGuideView,
  type TVRemoteEvent,
  useTVEventHandler,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle } from "react-native-svg";
import Video, { SelectedTrackType, type VideoRef } from "react-native-video";
import { Pressable } from "../../../components/Pressable";
import { COLORS } from "../../../components/ui";
import { ApiError, api, call, type Schemas, Unreachable } from "../../../lib/api";
import {
  type AudioOutput,
  CAN_PICK_OUTPUT,
  chooseAudioOutput,
  useAudioOutputs,
} from "../../../lib/audioOutput";
import { useKeys } from "../../../lib/input";
import { cachedPreferences } from "../../../lib/prefsCache";
import {
  type AutoInput,
  autoStep,
  type Quality,
  type QualityMode,
  readAutoLevel,
  readQualityMode,
  saveAutoLevel,
  saveQualityMode,
  UP_PROBATION_MS,
} from "../../../lib/quality";
import { episodeQuery, meQuery, movieQuery, preferencesQuery } from "../../../lib/queries";
import { nextScrubMs, REPEAT_WINDOW_MS, remoteAction, scrubStepMs } from "../../../lib/remote";
import { ui } from "../../../lib/scale";
import { session } from "../../../lib/session";
import { BatvisionSync } from "../../../lib/sync";
import { IS_TV } from "../../../lib/tv";

type Kind = "movie" | "episode";
type Info = Schemas["PlaybackInfo"];
type Local = NonNullable<ReturnType<typeof BatvisionSync.localPlayback>>;
type LocalAudio = { index: number; language: string | null; title: string | null };

const PROGRESS_EVERY_MS = 10_000;
const AUTO_EVERY_MS = 2_000;
/** Buffering this soon after a seek is the seek's, not a stall (as on the web). */
const SEEK_GRACE_MS = 3_000;
/** Throughput measures of a stream needed before trusting the estimate (as on the web). */
const MIN_SAMPLES = 3;
/** Watched from 90 % (D36). */
const isPlayed = (positionMs: number, durationMs: number | null | undefined) =>
  Boolean(durationMs && positionMs >= durationMs * 0.9);

const absolute = (url: string) =>
  url.startsWith("http") || url.startsWith("file:") ? url : `${session().server}${url}`;

export default function Player() {
  useKeepAwake();
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const params = useLocalSearchParams<{
    kind: Kind;
    id: string;
    offline?: string;
    /** "1": from the start, not from where it stopped (a TV page's "Start over"). */
    restart?: string;
  }>();
  const kind: Kind = params.kind === "episode" ? "episode" : "movie";
  const id = Number(params.id);
  const offline = params.offline === "1";
  const local: Local | null = useMemo(() => BatvisionSync.localPlayback(kind, id), [kind, id]);

  const online = !local && !offline;
  const movie = useQuery({ ...movieQuery(id), enabled: online && kind === "movie" });
  const episode = useQuery({ ...episodeQuery(id), enabled: online && kind === "episode" });
  const video = useRef<VideoRef>(null);
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [loading, setLoading] = useState(true);
  // Only re-renders the clock and the bar: the position itself is in `positionRef`.
  const [, setTime] = useState(0);
  const [seekable, setSeekable] = useState(0);
  const [controls, setControls] = useState(true);
  // iPadOS keeps its status bar and window controls over the top corners.
  const insets = useSafeAreaInsets();
  const [sheet, setSheet] = useState<"tracks" | "quality" | null>(null);
  // A downloaded copy holds every audio track (D40), listed by the player once loaded;
  // its tracks switch in place.
  const [localAudio, setLocalAudio] = useState<LocalAudio[]>([]);
  const [localAudioIndex, setLocalAudioIndex] = useState<number | null>(null);
  // A downloaded copy starts with the subtitle the account's preferences call for (D103),
  // until one is picked in the menu. Offline before they were ever loaded: forced only.
  const { data: me } = useQuery({ ...meQuery, enabled: !offline });
  const { data: prefs } = useQuery({ ...preferencesQuery, enabled: !offline, retry: false });
  const pickedSubtitle = useRef(false);
  const [localSubtitle, setLocalSubtitle] = useState<number | null>(null);
  useEffect(() => {
    if (!local || pickedSubtitle.current) return;
    const i = defaultSubtitle(
      local.subtitles,
      local.audioLanguage,
      prefs ?? cachedPreferences(),
      trackLanguage(me?.language ?? i18n.language),
    );
    setLocalSubtitle(i >= 0 ? i : null);
  }, [local, prefs, me, i18n.language]);
  // Subtitles are drawn here, from their WebVTT file, rather than by react-native-video:
  // given side-loaded subtitles, iOS keeps only the first audio track of the video, and
  // Android shows nothing.
  const [cues, setCues] = useState<Cue[]>([]);
  const subtitleUrl = local
    ? localSubtitle !== null
      ? local.subtitles[localSubtitle]?.url
      : undefined
    : info?.subtitle_url
      ? absolute(info.subtitle_url)
      : undefined;
  useEffect(() => {
    setCues([]);
    if (!subtitleUrl) return;
    let current = true;
    (subtitleUrl.startsWith("file:")
      ? new File(subtitleUrl).text()
      : fetch(subtitleUrl).then((r) => (r.ok ? r.text() : Promise.reject(new Error(r.statusText))))
    )
      .then((vtt) => current && setCues(parseWebVtt(vtt)))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [subtitleUrl]);
  const [mode, setMode] = useState<QualityMode>("auto");
  const modeLoaded = useRef(false);
  const [ended, setEnded] = useState(false);
  const positionRef = useRef(0); // absolute ms
  const barWidth = useRef(0);
  const { width: screenWidth } = useWindowDimensions();
  // Double tap on a side: back or forward 10 s, again for each extra tap (like most players).
  const lastTap = useRef<{ at: number; side: "left" | "right" | null; seeking: boolean }>({
    at: 0,
    side: null,
    seeking: false,
  });
  const [seekFlash, setSeekFlash] = useState<{ side: "left" | "right"; total: number } | null>(
    null,
  );
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Where the bar starts on screen, and the time under the finger while it drags (s).
  const barLeft = useRef(0);
  const [scrub, setScrub] = useState<number | null>(null);
  // Driven by keys: a TV remote (D112), or a gamepad or a keyboard (D125).
  const remote = useKeys();
  // Where the remote lands when the controls show, whether it's on the seek bar, and each
  // key press (the controls hide a while after the last one).
  const [tvFocus, setTvFocus] = useState<"play" | "seek">("play");
  const [onSeekBar, setOnSeekBar] = useState(false);
  const [activity, setActivity] = useState(0);
  const scrubRef = useRef<number | null>(null);
  const scrubKeys = useRef({ at: 0, repeats: 0 });
  const scrubTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const infoRef = useRef<Info | null>(null);
  infoRef.current = info;

  // Auto quality inputs (D60), of the stream playing: reset when a new one loads. A new
  // stream's first buffering is not a stall: counted as one, it brought every step up
  // straight back down, and Auto went up and down again every five minutes, each time
  // jumping in the video.
  const auto = useRef({
    estimate: null as number | null,
    samples: 0,
    /** The stream has played: buffering from now on is a stall. */
    started: false,
    stalls: [] as number[],
    stallingSince: null as number | null,
    loadingSince: Date.now() as number | null,
    stableSince: Date.now(),
    lastUpAt: 0,
    lastSeekAt: 0,
    failedUps: 0,
    /** A new stream was asked for and hasn't loaded yet. */
    switching: false,
  });
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  // Landscape, full screen. Not on iPad: iPadOS leaves rotation to the user, and a lock
  // it doesn't apply leaves the screen upright with its touches turned. A TV is both already.
  useEffect(() => {
    if (IS_TV) return;
    const lock = !(Platform.OS === "ios" && Platform.isPad);
    if (lock) void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.LANDSCAPE);
    void NavigationBar.setVisibilityAsync("hidden").catch(() => {});
    return () => {
      if (lock) void ScreenOrientation.unlockAsync();
      void NavigationBar.setVisibilityAsync("visible").catch(() => {});
    };
  }, []);

  const offset = info?.hls ? info.start_ms : 0;
  const duration = (local?.durationMs ?? info?.duration_ms ?? 0) / 1000;

  // ---- Session ---------------------------------------------------------------------------
  // Counts the calls to `start`: only the answer to the latest one is used (as on the web).
  const startSeq = useRef(0);
  const start = useCallback(
    async (
      opts: {
        startMs?: number;
        audio?: number | null;
        subtitle?: string | null;
        quality?: Quality;
        remember?: boolean;
        /** Another version (media file) of the item (D102). */
        version?: number;
      } = {},
    ) => {
      startSeq.current += 1;
      const seq = startSeq.current;
      setLoading(true);
      setError(null);
      setEnded(false);
      auto.current.loadingSince = Date.now();
      if (local || offline) {
        if (!local) setError(t("player.error"));
        return;
      }
      // A restart (a seek past what's produced, another quality, a retry) keeps the tracks
      // playing. Left out, the server picks them again by language: another track of the
      // same language, or the default one for a track without a language. Another version
      // has other tracks: picked again from the preferences.
      const playing = opts.version === undefined ? infoRef.current : null;
      const audio = opts.audio ?? playing?.audio_index ?? undefined;
      const subtitle =
        opts.subtitle !== undefined
          ? (opts.subtitle ?? "off")
          : playing
            ? (playing.subtitle ?? "off")
            : undefined;
      try {
        // The first start runs before the saved mode is in the state: read it here.
        const chosen = modeLoaded.current ? mode : await readQualityMode();
        const quality = opts.quality ?? (chosen === "auto" ? await readAutoLevel() : chosen);
        const next = await call(
          api().POST("/api/playback", {
            body: {
              kind,
              id,
              capabilities: BatvisionSync.capabilities(),
              start_ms: opts.startMs !== undefined ? Math.round(opts.startMs) : undefined,
              audio_index: audio,
              subtitle,
              remember: opts.remember ?? false,
              quality,
              // The version playing stays (a seek, a track): the server only remembers changes.
              media_file_id: (opts.version ?? infoRef.current?.media_file_id) || undefined,
            },
          }),
        );
        const previous = infoRef.current;
        // A newer request is on its way (taps on +10 s, a track then a seek), or the
        // player closed: this answer is dropped, and the session it opened stopped.
        if (seq !== startSeq.current) {
          if (next.session_id && next.session_id !== previous?.session_id)
            void api()
              .POST("/api/playback/stop", { body: { session_id: next.session_id } })
              .catch(() => {});
          return;
        }
        if (previous?.session_id && previous.session_id !== next.session_id)
          void api().POST("/api/playback/stop", { body: { session_id: previous.session_id } });
        setInfo(next);
      } catch (e) {
        if (seq !== startSeq.current) return;
        if (e instanceof Unreachable && local) return;
        // The server's stable code (a full disk, too many transcodes), translated.
        setError(
          e instanceof ApiError
            ? t(`errors.${e.code}`, { defaultValue: e.message, seconds: 60 })
            : t("player.error"),
        );
        setLoading(false);
        auto.current.switching = false;
      }
    },
    [kind, id, local, offline, mode, t],
  );

  useEffect(() => {
    void readQualityMode().then((saved) => {
      modeLoaded.current = true;
      setMode(saved);
    });
  }, []);

  // Start once; later restarts come from the controls. Closed: an answer still on its way
  // is dropped, and its session stopped, by `start`.
  // biome-ignore lint/correctness/useExhaustiveDependencies: run on mount only
  useEffect(() => {
    void start(params.restart === "1" ? { startMs: 0 } : {});
    return () => {
      startSeq.current += 1;
    };
  }, []);

  // ---- Progress --------------------------------------------------------------------------
  const report = useCallback(() => {
    const position = Math.round(positionRef.current);
    if (position <= 0) return;
    if (local) {
      BatvisionSync.reportProgress(kind, id, position, isPlayed(position, local.durationMs));
      return;
    }
    void api()
      .POST("/api/progress", { body: { kind, id, position_ms: position } })
      .catch(() => {});
  }, [kind, id, local]);

  useEffect(() => {
    if (paused) return;
    const timer = setInterval(report, PROGRESS_EVERY_MS);
    return () => clearInterval(timer);
  }, [paused, report]);

  useEffect(
    () => () => {
      report();
      const last = infoRef.current;
      if (last?.session_id)
        void api()
          .POST("/api/playback/stop", { body: { session_id: last.session_id } })
          .catch(() => {});
      void qc.invalidateQueries();
    },
    [report, qc],
  );

  // ---- Auto quality ----------------------------------------------------------------------
  useEffect(() => {
    if (mode !== "auto" || !info || local) return;
    const timer = setInterval(() => {
      const a = auto.current;
      if (a.switching) return;
      // Paused, nothing is needed from the network.
      if (a.started && pausedRef.current && a.stallingSince === null) return;
      const now = Date.now();
      const input: AutoInput = {
        current: info.quality,
        options: info.qualities,
        estimateKbps: a.samples >= MIN_SAMPLES ? a.estimate : null,
        stalls: a.stalls,
        stallingSince: a.stallingSince,
        loadingSince: a.loadingSince,
        now,
        stableSince: a.stableSince,
        lastUpAt: a.lastUpAt,
        failedUps: a.failedUps,
      };
      const next = autoStep(input);
      if (!next || next === info.quality) return;
      const up =
        info.qualities.findIndex((q) => q.quality === next) <
        info.qualities.findIndex((q) => q.quality === info.quality);
      if (up) a.lastUpAt = now;
      // Down soon after going up: that step failed, the next attempt waits longer.
      else if (a.lastUpAt && now - a.lastUpAt < UP_PROBATION_MS) a.failedUps += 1;
      a.switching = true;
      void saveAutoLevel(next);
      void start({ startMs: positionRef.current, quality: next });
    }, AUTO_EVERY_MS);
    return () => clearInterval(timer);
  }, [mode, info, local, start]);

  // Timeline thumbnails (D99) of the version playing (D102), once it is known: the server
  // makes them on first ask, so ask again meanwhile.
  const version = !local && info ? info.media_file_id : undefined;
  const trickplay = useQuery({
    queryKey: ["trickplay", kind, id, version],
    queryFn: () =>
      call(
        api().GET("/api/playback/trickplay", {
          params: { query: { kind, id, media_file_id: version } },
        }),
      ),
    enabled: !offline && (!!local || version !== undefined),
    retry: false,
    refetchInterval: (q) => (q.state.data?.status === "pending" ? 10_000 : false),
  });
  const thumbnails = trickplay.data?.status === "ready" ? trickplay.data : undefined;
  useEffect(() => {
    // Fetched ahead: the first drag shows a picture, not a blank box.
    if (thumbnails) void Image.prefetch(thumbnails.sheets.map(absolute));
  }, [thumbnails]);

  // ---- Controls --------------------------------------------------------------------------
  const seekTo = (absoluteMs: number) => {
    const target = Math.max(0, Math.min(absoluteMs, duration * 1000 || absoluteMs));
    const streamSeconds = (target - offset) / 1000;
    // Taps add up: the next +10 s starts from here, not from the last progress event.
    positionRef.current = target;
    auto.current.lastSeekAt = Date.now();
    setTime(streamSeconds);
    // Inside what's produced: seek; outside an HLS session: start a new one there.
    if (!info?.hls || (streamSeconds >= 0 && streamSeconds <= seekable))
      video.current?.seek(streamSeconds);
    else void start({ startMs: target });
  };

  // ---- TV remote (D112), gamepad (D125) --------------------------------------------------
  const remoteRef = useRef(remote);
  remoteRef.current = remote;
  const controlsRef = useRef(controls);
  controlsRef.current = controls;
  const seekRef = useRef(seekTo);
  seekRef.current = seekTo;
  const showScrub = (seconds: number | null) => {
    scrubRef.current = seconds;
    setScrub(seconds);
  };
  /** The preview's time becomes the playing one. */
  const commitScrub = () => {
    if (scrubTimer.current) clearTimeout(scrubTimer.current);
    scrubTimer.current = null;
    const target = scrubRef.current;
    showScrub(null);
    if (target !== null) seekRef.current(target * 1000);
  };
  const commitRef = useRef(commitScrub);
  commitRef.current = commitScrub;
  const showControls = (focus: "play" | "seek") => {
    if (controlsRef.current) return;
    setTvFocus(focus);
    setControls(true);
  };
  const onRemote = (evt: TVRemoteEvent) => {
    // Once per press: Android TV hands React Native the key's release (1), not its press.
    if (Number(evt.eventKeyAction) !== 1) return;
    setActivity((a) => a + 1);
    // The tracks and quality menu has its own buttons.
    if (sheet) return;
    const action = remoteAction(evt.eventType, { controls, onSeekBar });
    switch (action.type) {
      case "toggle":
        setPaused((p) => !p);
        showControls("play");
        break;
      case "play":
        setPaused(false);
        break;
      case "pause":
        setPaused(true);
        showControls("play");
        break;
      case "show":
        showControls("play");
        break;
      case "scrub": {
        // The picture under the seek bar follows; the jump comes once the keys stop.
        const now = Date.now();
        const keys = scrubKeys.current;
        keys.repeats = now - keys.at < REPEAT_WINDOW_MS ? keys.repeats + 1 : 0;
        keys.at = now;
        const from = scrubRef.current !== null ? scrubRef.current * 1000 : positionRef.current;
        const step = action.steps * scrubStepMs(keys.repeats);
        showScrub(nextScrubMs(from, step, duration * 1000) / 1000);
        showControls("seek");
        if (scrubTimer.current) clearTimeout(scrubTimer.current);
        scrubTimer.current = setTimeout(() => commitRef.current(), 900);
        break;
      }
      case "none":
        break;
    }
  };
  const remoteHandler = useRef(onRemote);
  remoteHandler.current = onRemote;
  // Only keys send these: a phone used by touch never gets one.
  useTVEventHandler(
    useCallback((evt: TVRemoteEvent) => {
      if (evt.eventType !== "focus" && evt.eventType !== "blur") remoteHandler.current(evt);
    }, []),
  );

  // Back, with keys: drops a seek in progress, then hides the controls, then leaves.
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!remoteRef.current) return false;
      if (scrubRef.current !== null) {
        if (scrubTimer.current) clearTimeout(scrubTimer.current);
        scrubTimer.current = null;
        scrubRef.current = null;
        setScrub(null);
        return true;
      }
      if (controlsRef.current) {
        setControls(false);
        return true;
      }
      return false;
    });
    return () => {
      sub.remove();
      if (scrubTimer.current) clearTimeout(scrubTimer.current);
    };
  }, []);

  // The controls step aside a few seconds after the last key, while the video plays.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each key press restarts the wait
  useEffect(() => {
    if (!remote || !controls || paused || sheet || scrub !== null) return;
    const timer = setTimeout(() => setControls(false), 5_000);
    return () => clearTimeout(timer);
  }, [remote, controls, paused, sheet, scrub, activity]);

  // Leaving the player (back, another screen): stop and save now. The screen itself
  // may be torn down a few seconds later, and must not keep playing meanwhile.
  useFocusEffect(
    useCallback(
      () => () => {
        setPaused(true);
        report();
      },
      [report],
    ),
  );

  const goNext = () => {
    const nextId = local ? local.nextEpisodeId : info?.next_episode_id;
    if (!nextId) return;
    report();
    router.replace({
      pathname: "/watch/[kind]/[id]",
      params: { kind: "episode", id: String(nextId), ...(offline ? { offline: "1" } : {}) },
    });
  };

  // A new object on every render would make the player reload the video at its start
  // position, losing seeks: rebuilt only when the stream itself changes.
  const source = useMemo(
    () =>
      local
        ? { uri: local.url, startPosition: local.positionMs }
        : info
          ? {
              uri: absolute(info.url),
              type: info.hls ? "m3u8" : undefined,
              startPosition: info.hls ? 0 : info.start_ms,
            }
          : null,
    [local, info],
  );
  // The source the player has loaded. Until a new one loads (another track, a seek past
  // what's produced), the old one's progress is another stream's: its time is not ours.
  const loadedSource = useRef<typeof source>(null);
  const lastProgress = useRef(-1);
  useEffect(() => {
    if (source) setLoading(true);
  }, [source]);

  const title = local
    ? [local.meta.title, local.meta.episodeTitle].filter(Boolean).join(" · ")
    : kind === "movie"
      ? (movie.data?.title ?? "")
      : [episode.data?.series_title, episode.data?.title].filter(Boolean).join(" · ");
  const currentSubtitle = info?.subtitle && info.subtitle !== "off" ? info.subtitle : null;
  // The tracks menu, from the server's session or from the downloaded copy.
  const audioOptions: LocalAudio[] = local
    ? localAudio
    : (info?.audio_tracks ?? []).map((a) => ({
        index: a.index,
        language: a.language ?? null,
        title: a.title ?? null,
      }));
  const audioSelected = local ? (localAudioIndex ?? localAudio[0]?.index) : info?.audio_index;
  const subtitleOptions = local
    ? local.subtitles.map((s, i) => ({
        id: `l${i}`,
        language: s.language,
        title: null as string | null,
        kind: s.kind,
      }))
    : (info?.subtitles ?? []).map((s) => ({
        id: s.id,
        language: s.language ?? null,
        title: s.title ?? null,
        kind: s.kind as string,
      }));
  const subtitleSelected = local
    ? localSubtitle === null
      ? null
      : `l${localSubtitle}`
    : currentSubtitle;
  // Where the sound goes (Android, D126): offered once there's a choice to make.
  const { outputs, choice: outputChoice } = useAudioOutputs();
  const outputOptions: (AudioOutput & { absent?: boolean })[] = [...outputs];
  if (outputChoice && !outputs.some((o) => o.id === outputChoice)) {
    const [kind = "usb", ...name] = outputChoice.split(":");
    outputOptions.push({
      id: outputChoice,
      kind: kind as AudioOutput["kind"],
      name: name.join(":"),
      absent: true,
    });
  }
  const outputLabel = (o: AudioOutput) =>
    o.kind === "speaker" ? t("player.output.speaker") : o.name || t(`player.output.${o.kind}`);
  const languageLabel = (code: string | null | undefined) =>
    languageName(code, i18n.language) ?? t("player.unknownLanguage");
  const position = positionRef.current / 1000;
  // A transcode's subtitles are shifted to its start, like its stream.
  const streamTime = (positionRef.current - offset) / 1000;
  const nextId = local ? local.nextEpisodeId : info?.next_episode_id;

  // On a TV (D128): a veil at the top and the bottom only, the title in the corner, a thick
  // bar with its picture, the time left and when it ends, the buttons in a row under it.
  const tvShown = scrub ?? position;
  const tvEnd = duration
    ? new Date(Date.now() + Math.max(0, duration - position) * 1000).toLocaleTimeString(
        i18n.language,
        { hour: "2-digit", minute: "2-digit" },
      )
    : null;
  const tvKicker = local
    ? local.meta.episodeTitle
      ? local.meta.title
      : null
    : kind === "episode"
      ? (episode.data?.series_title ?? null)
      : null;
  const tvTitle = local
    ? (local.meta.episodeTitle ?? local.meta.title)
    : kind === "movie"
      ? (movie.data?.title ?? "")
      : episode.data?.title ||
        episodeCode(episode.data?.season_number, episode.data?.episode_number);
  const tvControls = (
    <View pointerEvents="box-none" style={{ position: "absolute", inset: 0 }}>
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 130,
          experimental_backgroundImage: "linear-gradient(180deg, rgba(0,0,0,0.75), rgba(0,0,0,0))",
        }}
      />
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          bottom: 0,
          left: 0,
          right: 0,
          height: 260,
          experimental_backgroundImage:
            "linear-gradient(0deg, rgba(0,0,0,0.88) 0%, rgba(0,0,0,0.6) 50%, rgba(0,0,0,0) 100%)",
        }}
      />
      <View
        style={{
          position: "absolute",
          top: 27,
          left: 48,
          right: 48,
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "flex-start",
        }}
      >
        <View style={{ gap: 3, flexShrink: 1 }}>
          {tvKicker ? (
            <Text
              numberOfLines={1}
              style={{
                color: COLORS.accent,
                fontSize: 12,
                fontWeight: "700",
                letterSpacing: 1.6,
                textTransform: "uppercase",
              }}
            >
              {tvKicker}
            </Text>
          ) : null}
          <Text numberOfLines={1} style={{ color: COLORS.fg, fontSize: 20, fontWeight: "800" }}>
            {tvTitle}
          </Text>
        </View>
        <Text style={{ color: "#dcdce3", fontSize: 16, fontWeight: "600" }}>
          {new Date().toLocaleTimeString(i18n.language, { hour: "2-digit", minute: "2-digit" })}
        </Text>
      </View>
      <View style={{ position: "absolute", left: 48, right: 48, bottom: 27, gap: 10 }}>
        {scrub !== null && thumbnails ? (
          <SeekThumbnail
            info={thumbnails}
            at={scrub * 1000}
            ratio={duration ? scrub / duration : 0}
            barWidth={barWidth.current}
            width={200}
            bottom={108}
          />
        ) : null}
        {scrub !== null && !thumbnails ? (
          <Text
            style={{ color: COLORS.accent, fontSize: 14, fontWeight: "800", alignSelf: "center" }}
          >
            {scrub >= position ? "+" : "−"}
            {formatClock(Math.abs(scrub - position))}
          </Text>
        ) : null}
        <Pressable
          testID="seek-bar"
          accessibilityRole="adjustable"
          accessibilityLabel={t("player.seek")}
          hasTVPreferredFocus={tvFocus === "seek"}
          noRing
          onFocus={() => setOnSeekBar(true)}
          onBlur={() => setOnSeekBar(false)}
          onPress={() => {
            if (scrubRef.current !== null) commitRef.current();
            else setPaused((p) => !p);
          }}
          style={{ height: 18, justifyContent: "center" }}
          onLayout={(e) => {
            barWidth.current = e.nativeEvent.layout.width;
          }}
        >
          <View
            style={{
              height: onSeekBar ? 6 : 4,
              borderRadius: 3,
              overflow: "hidden",
              backgroundColor: "rgba(244,244,246,0.25)",
            }}
          >
            <View
              style={{
                height: "100%",
                width: `${duration ? Math.min(100, (position / duration) * 100) : 0}%`,
                backgroundColor: COLORS.accent,
              }}
            />
          </View>
          {onSeekBar && duration ? (
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                left: `${Math.min(100, (tvShown / duration) * 100)}%`,
                width: 16,
                height: 16,
                marginLeft: -8,
                borderRadius: 8,
                backgroundColor: COLORS.accent,
                boxShadow: "0 0 0 4px rgba(244,183,64,0.35)",
              }}
            />
          ) : null}
        </Pressable>
        <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
          <Text testID="player-time" style={{ color: "#dcdce3", fontSize: 14, fontWeight: "600" }}>
            {formatClock(tvShown)}
          </Text>
          <Text style={{ color: "#dcdce3", fontSize: 14, fontWeight: "600" }}>
            {duration
              ? `−${formatClock(Math.max(0, duration - tvShown))}${tvEnd ? ` · ${t("tv.endsAt", { time: tvEnd })}` : ""}`
              : ""}
          </Text>
        </View>
        {/* Down from the bar lands on Play, or on the button last used, not on the nearest. */}
        <TVFocusGuideView
          autoFocus
          style={{ flexDirection: "row", alignItems: "center", gap: 8, marginTop: 4 }}
        >
          <TvRound
            testID="play-pause"
            label={t(paused ? "player.play" : "player.pause")}
            preferred={remote && tvFocus === "play"}
            onPress={() => setPaused((p) => !p)}
            icon={(color) =>
              paused ? (
                <Play color={color} fill={color} size={16} />
              ) : (
                <Pause color={color} fill={color} size={16} />
              )
            }
          >
            {loading && !error ? (
              <View
                testID="player-loading"
                pointerEvents="none"
                style={{ position: "absolute", inset: 2 }}
              >
                <Buffering />
              </View>
            ) : null}
          </TvRound>
          <TvRound
            testID="back-10"
            label={t("player.back10")}
            onPress={() => seekTo(positionRef.current - 10_000)}
            icon={(color) => <RotateCcw color={color} size={16} />}
          />
          <TvRound
            testID="forward-10"
            label={t("player.forward10")}
            onPress={() => seekTo(positionRef.current + 10_000)}
            icon={(color) => <RotateCw color={color} size={16} />}
          />
          <View style={{ flex: 1 }} />
          {local || info ? (
            <TvPill
              testID="tracks-menu"
              label={t("player.tracks")}
              onPress={() => setSheet("tracks")}
              icon={(color) => <Languages color={color} size={15} />}
            />
          ) : null}
          {!local ? (
            <TvPill
              testID="quality-menu"
              label={t("player.quality")}
              onPress={() => setSheet("quality")}
              icon={(color) => <Settings2 color={color} size={15} />}
            />
          ) : null}
          {nextId && kind === "episode" ? (
            <TvPill
              label={t("player.nextEpisode")}
              onPress={goNext}
              icon={(color) => <SkipForward color={color} size={15} />}
            />
          ) : null}
        </TVFocusGuideView>
      </View>
    </View>
  );

  return (
    <View className="flex-1 bg-black">
      <StatusBar hidden />
      {source ? (
        <Video
          ref={video}
          source={source}
          style={{ position: "absolute", inset: 0 }}
          resizeMode="contain"
          paused={paused}
          controls={false}
          // Transcoded streams are growing HLS playlists: not a live broadcast.
          controlsStyles={{ hideLiveBadge: true }}
          reportBandwidth
          // A TV's home button leaves the video; no picture in picture there.
          enterPictureInPictureOnLeave={!IS_TV}
          selectedAudioTrack={
            local && localAudioIndex !== null
              ? { type: SelectedTrackType.INDEX, value: localAudioIndex }
              : undefined
          }
          // Subtitles are drawn over the video (see `cues`), never by the player itself.
          selectedTextTrack={{ type: SelectedTrackType.DISABLED }}
          // Drawn subtitles follow the clock: a quarter second keeps them in step.
          progressUpdateInterval={250}
          onLoad={(data) => {
            if (local) {
              const tracks = (data.audioTracks ?? []).map((a) => ({
                index: a.index,
                language: a.language || null,
                // ffmpeg's default handler name says nothing.
                title: a.title && a.title !== "SoundHandler" ? a.title : null,
              }));
              setLocalAudio(tracks);
              // The language asked for when downloading plays first.
              const preferred = tracks.find((a) => sameLanguage(a.language, local.audioLanguage));
              setLocalAudioIndex((chosen) => chosen ?? preferred?.index ?? null);
            }
            loadedSource.current = source;
            lastProgress.current = -1;
            setLoading(false);
            Object.assign(auto.current, {
              estimate: null,
              samples: 0,
              started: false,
              stalls: [],
              stallingSince: null,
              loadingSince: null,
              stableSince: Date.now(),
              switching: false,
            });
          }}
          onProgress={(p) => {
            if (loadedSource.current !== source) return;
            // The picture moves: the wait is over, whatever the buffering events said
            // (Android TV may not send the end of one).
            if (p.currentTime !== lastProgress.current) {
              if (lastProgress.current >= 0) {
                setLoading(false);
                auto.current.started = true;
              }
              lastProgress.current = p.currentTime;
            }
            setTime(p.currentTime);
            setSeekable(p.seekableDuration);
            positionRef.current = offset + p.currentTime * 1000;
          }}
          onBuffer={({ isBuffering }) => {
            const a = auto.current;
            const now = Date.now();
            if (isBuffering) {
              // Only once the stream played, and not right after a seek.
              if (a.started && a.stallingSince === null && now - a.lastSeekAt >= SEEK_GRACE_MS) {
                a.stallingSince = now;
                a.stalls.push(now);
              }
            } else if (a.stallingSince !== null) {
              a.stallingSince = null;
              a.stableSince = now;
            }
            setLoading(isBuffering);
          }}
          onPlaybackStateChanged={({ isPlaying }) => {
            if (isPlaying && loadedSource.current === source) {
              setLoading(false);
              auto.current.started = true;
            }
          }}
          onBandwidthUpdate={(b) => {
            if (loadedSource.current !== source) return;
            auto.current.estimate = b.bitrate / 1000;
            auto.current.samples += 1;
          }}
          onEnd={() => {
            setEnded(true);
            positionRef.current = duration * 1000;
            report();
          }}
          onError={() => setError(t("player.error"))}
        />
      ) : null}

      <Pressable
        testID="player-surface"
        className="absolute inset-0"
        // Driven by keys, the remote's keys drive the player (D112, D125), not this surface.
        focusable={!remote}
        onPress={(e) => {
          const x = e.nativeEvent.locationX / (screenWidth || 1);
          const side = x < 1 / 3 ? "left" : x > 2 / 3 ? "right" : null;
          const now = Date.now();
          const last = lastTap.current;
          if (side && last.side === side && now - last.at < 350) {
            seekTo(positionRef.current + (side === "left" ? -10_000 : 10_000));
            // The first tap of the pair showed or hid the controls: put them back.
            if (!last.seeking) setControls((c) => !c);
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
          setControls((c) => !c);
        }}
      />

      {seekFlash ? (
        <View
          testID="seek-flash"
          pointerEvents="none"
          className={`absolute inset-y-0 w-1/3 items-center justify-center ${
            seekFlash.side === "left" ? "left-0" : "right-0"
          }`}
        >
          <View className="flex-row items-center gap-2 rounded-full bg-black/60 px-4 py-2">
            {seekFlash.side === "left" ? (
              <RotateCcw color={COLORS.fg} size={ui(18)} />
            ) : (
              <RotateCw color={COLORS.fg} size={ui(18)} />
            )}
            <Text className="text-sm font-semibold text-fg">
              {seekFlash.side === "left" ? "−" : "+"}
              {seekFlash.total} s
            </Text>
          </View>
        </View>
      ) : null}

      {/* With the controls, the wait turns around the play button instead. */}
      {loading && !error && !controls ? (
        <View
          testID="player-loading"
          pointerEvents="none"
          className="absolute inset-0 items-center justify-center"
        >
          <View style={{ width: ui(52), height: ui(52) }}>
            <Buffering track />
          </View>
        </View>
      ) : null}

      {error ? (
        <View className="absolute inset-0 items-center justify-center gap-4">
          <Text className="text-base text-fg">{error}</Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void start({ startMs: positionRef.current })}
            className="rounded-xl bg-surface-2 px-4 py-3"
          >
            <Text className="font-semibold text-fg">{t("player.retry")}</Text>
          </Pressable>
        </View>
      ) : null}

      {controls && IS_TV ? tvControls : null}
      {controls && !IS_TV ? (
        <View
          pointerEvents="box-none"
          className="absolute inset-0 justify-between bg-black/40"
          style={{
            paddingTop: insets.top + 16,
            paddingBottom: insets.bottom + 16,
            paddingLeft: insets.left + 16,
            paddingRight: insets.right + 16,
          }}
        >
          <View className="flex-row items-center gap-3">
            <Pressable
              testID="player-back"
              accessibilityRole="button"
              accessibilityLabel={t("common.back")}
              onPress={() => {
                setPaused(true);
                router.back();
              }}
              className="size-10 items-center justify-center rounded-full bg-black/50"
            >
              <ArrowLeft color={COLORS.fg} size={ui(20)} />
            </Pressable>
            <Text numberOfLines={1} className="flex-1 text-base font-semibold text-fg">
              {title}
            </Text>
            {!local ? (
              <Pressable
                testID="quality-menu"
                accessibilityRole="button"
                accessibilityLabel={t("player.quality")}
                onPress={() => setSheet("quality")}
                className="size-10 items-center justify-center"
              >
                <Settings2 color={COLORS.fg} size={ui(20)} />
              </Pressable>
            ) : null}
            {local || info ? (
              <Pressable
                testID="tracks-menu"
                accessibilityRole="button"
                accessibilityLabel={t("player.tracks")}
                onPress={() => setSheet("tracks")}
                className="size-10 items-center justify-center"
              >
                <Languages color={COLORS.fg} size={ui(20)} />
              </Pressable>
            ) : null}
          </View>
          <View className="flex-row items-center justify-center gap-10">
            <Pressable
              testID="back-10"
              accessibilityRole="button"
              accessibilityLabel={t("player.back10")}
              onPress={() => seekTo(positionRef.current - 10_000)}
            >
              <RotateCcw color={COLORS.fg} size={ui(28)} />
            </Pressable>
            <Pressable
              testID="play-pause"
              accessibilityRole="button"
              hasTVPreferredFocus={remote && tvFocus === "play"}
              accessibilityLabel={t(paused ? "player.play" : "player.pause")}
              onPress={() => setPaused((p) => !p)}
              className="size-16 items-center justify-center rounded-full bg-black/50"
            >
              {paused ? (
                <Play color={COLORS.fg} size={ui(30)} fill={COLORS.fg} />
              ) : (
                <Pause color={COLORS.fg} size={ui(30)} fill={COLORS.fg} />
              )}
              {loading && !error ? (
                <View
                  testID="player-loading"
                  pointerEvents="none"
                  style={{ position: "absolute", inset: 3 }}
                >
                  <Buffering />
                </View>
              ) : null}
            </Pressable>
            <Pressable
              testID="forward-10"
              accessibilityRole="button"
              accessibilityLabel={t("player.forward10")}
              onPress={() => seekTo(positionRef.current + 10_000)}
            >
              <RotateCw color={COLORS.fg} size={ui(28)} />
            </Pressable>
          </View>
          <View className="gap-2">
            {(ended || (duration && position > duration - 30)) && nextId ? (
              <Pressable
                accessibilityRole="button"
                onPress={goNext}
                className="flex-row items-center gap-2 self-end rounded-xl bg-accent px-4 py-2"
              >
                <SkipForward color={COLORS.accentInk} size={ui(16)} />
                <Text className="font-semibold text-accent-ink">{t("player.nextEpisode")}</Text>
              </Pressable>
            ) : null}
            {scrub !== null && thumbnails ? (
              <SeekThumbnail
                info={thumbnails}
                at={scrub * 1000}
                ratio={duration ? scrub / duration : 0}
                barWidth={barWidth.current}
              />
            ) : null}
            {remote ? (
              // The remote on the bar: left and right move the picture; OK jumps there at once,
              // or pauses and plays when no seek is pending.
              <Pressable
                testID="seek-bar"
                accessibilityRole="adjustable"
                hasTVPreferredFocus={tvFocus === "seek"}
                onFocus={() => setOnSeekBar(true)}
                onBlur={() => setOnSeekBar(false)}
                onPress={() => {
                  if (scrubRef.current !== null) commitRef.current();
                  else setPaused((p) => !p);
                }}
                className="h-6 justify-center rounded-full px-1"
                onLayout={(e) => {
                  barWidth.current = e.nativeEvent.layout.width;
                }}
              >
                <View className="h-1 overflow-hidden rounded-full bg-white/25">
                  <View
                    className="h-full bg-accent"
                    style={{
                      width: `${duration ? Math.min(100, ((scrub ?? position) / duration) * 100) : 0}%`,
                    }}
                  />
                </View>
              </Pressable>
            ) : (
              <>
                {/* Tap to jump, or drag: the picture under the finger shows, the jump is on release. */}
                <View
                  testID="seek-bar"
                  className="h-6 justify-center"
                  onStartShouldSetResponder={() => true}
                  onResponderGrant={(e) => {
                    const { locationX, pageX } = e.nativeEvent;
                    barLeft.current = pageX - locationX;
                    const width = barWidth.current;
                    if (width > 0 && duration > 0)
                      setScrub(Math.min(1, Math.max(0, locationX / width)) * duration);
                  }}
                  onResponderMove={(e) => {
                    const width = barWidth.current;
                    const x = e.nativeEvent.pageX - barLeft.current;
                    if (width > 0 && duration > 0)
                      setScrub(Math.min(1, Math.max(0, x / width)) * duration);
                  }}
                  onResponderRelease={() => {
                    if (scrub !== null) seekTo(scrub * 1000);
                    setScrub(null);
                  }}
                  onResponderTerminate={() => setScrub(null)}
                  onLayout={(e) => {
                    barWidth.current = e.nativeEvent.layout.width;
                  }}
                >
                  <View className="h-1 overflow-hidden rounded-full bg-white/25">
                    <View
                      className="h-full bg-accent"
                      style={{
                        width: `${duration ? Math.min(100, ((scrub ?? position) / duration) * 100) : 0}%`,
                      }}
                    />
                  </View>
                </View>
              </>
            )}
            <View className="flex-row justify-between">
              <Text testID="player-time" className="text-xs text-fg">
                {formatClock(scrub ?? position)}
              </Text>
              <Text className="text-xs text-fg">{duration ? formatClock(duration) : ""}</Text>
            </View>
          </View>
        </View>
      ) : null}

      {/* Over the controls, undimmed: under another layer, iOS also hides it from accessibility. */}
      {cueAt(cues, streamTime) ? (
        <View
          // box-none, not none: iOS leaves untouchable views out of the accessibility tree.
          pointerEvents="box-none"
          className="absolute inset-x-0 items-center px-8"
          // Above the seek bar while the controls show.
          style={{
            bottom: insets.bottom + (IS_TV ? (controls ? 150 : 40) : ui(controls ? 112 : 32)),
          }}
        >
          <Text
            testID="subtitle-cue"
            className="rounded-md bg-black/60 px-2 py-1 text-center text-lg text-white"
          >
            {cueAt(cues, streamTime)}
          </Text>
        </View>
      ) : null}

      <Modal
        visible={sheet !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setSheet(null)}
        supportedOrientations={["landscape"]}
      >
        {/* Neither the backdrop nor the sheet become one element (iOS would merge every
            choice into it): each choice stays its own button. On a TV neither takes the
            remote either: a focused backdrop covers the screen, so no arrow finds a choice
            next to it, and OK closed the menu (D112). */}
        <Pressable
          accessible={false}
          focusable={!remote}
          // A choice's focus reaches it too: no ring of its own.
          ringOnChild
          className="flex-1 items-end justify-center bg-black/60 p-6"
          onPress={() => setSheet(null)}
        >
          <Pressable
            accessible={false}
            focusable={!remote}
            ringOnChild
            className={`max-h-full ${IS_TV ? "w-96" : "w-80"} rounded-card bg-surface p-4`}
            onPress={() => {}}
          >
            <ScrollView contentContainerClassName="gap-1">
              {sheet === "quality" && info && info.versions.length > 1 ? (
                <>
                  <Text className="mb-2 text-base font-semibold text-fg">
                    {t("player.version")}
                  </Text>
                  {info.versions.map((v) => {
                    const selected = v.id === info.media_file_id;
                    return (
                      <Pressable
                        key={v.id}
                        testID={`version-${v.id}`}
                        onPress={() => {
                          setSheet(null);
                          // Another file: tracks are picked again from the preferences.
                          if (!selected)
                            void start({
                              startMs: positionRef.current,
                              quality: info.quality,
                              version: v.id,
                            });
                        }}
                        className={`rounded-lg px-3 py-2.5 ${selected ? "bg-accent/15" : ""}`}
                      >
                        <Text className={selected ? "font-semibold text-accent" : "text-fg"}>
                          {v.label}
                        </Text>
                        <Text className="text-xs text-faint">
                          {[
                            formatBytes(v.size_bytes, i18n.language),
                            v.default ? t("player.defaultVersion") : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </Text>
                      </Pressable>
                    );
                  })}
                  <View className="h-3" />
                </>
              ) : null}
              {sheet === "quality" && info ? (
                <>
                  <Text className="mb-2 text-base font-semibold text-fg">
                    {t("player.quality")}
                  </Text>
                  {(["auto", ...info.qualities.map((q) => q.quality)] as QualityMode[]).map((q) => {
                    const option = info.qualities.find((o) => o.quality === q);
                    const detail = option
                      ? option.original
                        ? t("player.original")
                        : `${option.height}p`
                      : "";
                    const selected = q === mode;
                    return (
                      <Pressable
                        key={q}
                        testID={`quality-${q}`}
                        // The remote starts on the current choice.
                        hasTVPreferredFocus={remote && selected}
                        onPress={() => {
                          setSheet(null);
                          setMode(q);
                          void saveQualityMode(q);
                          if (q !== "auto" && q !== info.quality)
                            void start({ startMs: positionRef.current, quality: q });
                        }}
                        className={`flex-row justify-between rounded-lg px-3 py-2.5 ${selected ? "bg-accent/15" : ""}`}
                      >
                        <Text className={selected ? "font-semibold text-accent" : "text-fg"}>
                          {t(`player.qualityLevel.${q}`)}
                        </Text>
                        <Text className="text-xs text-faint">{detail}</Text>
                      </Pressable>
                    );
                  })}
                </>
              ) : null}
              {sheet === "tracks" && (local || info) ? (
                <>
                  <Text className="mb-2 text-base font-semibold text-fg">{t("player.audio")}</Text>
                  {audioOptions.map((a) => (
                    <Pressable
                      key={a.index}
                      testID={`audio-${a.index}`}
                      hasTVPreferredFocus={remote && a.index === audioSelected}
                      onPress={() => {
                        setSheet(null);
                        if (local) setLocalAudioIndex(a.index);
                        else
                          void start({
                            startMs: positionRef.current,
                            audio: a.index,
                            remember: true,
                          });
                      }}
                      className={`rounded-lg px-3 py-2.5 ${a.index === audioSelected ? "bg-accent/15" : ""}`}
                    >
                      <Text
                        className={
                          a.index === audioSelected ? "font-semibold text-accent" : "text-fg"
                        }
                      >
                        {[languageLabel(a.language), a.title].filter(Boolean).join(" · ")}
                      </Text>
                    </Pressable>
                  ))}
                  <Text className="mb-2 mt-4 text-base font-semibold text-fg">
                    {t("player.subtitles")}
                  </Text>
                  {[
                    { id: null as string | null, label: t("player.off") },
                    ...subtitleOptions.map((s) => ({
                      id: s.id as string | null,
                      label: [
                        languageLabel(s.language),
                        s.title,
                        s.kind !== "normal"
                          ? t(`player.kind.${s.kind}`, { defaultValue: "" })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    })),
                  ].map((s) => (
                    <Pressable
                      key={s.id ?? "off"}
                      testID={`subtitle-${s.id ?? "off"}`}
                      onPress={() => {
                        setSheet(null);
                        if (local) {
                          pickedSubtitle.current = true;
                          setLocalSubtitle(s.id === null ? null : Number(s.id.slice(1)));
                        } else
                          void start({
                            startMs: positionRef.current,
                            subtitle: s.id,
                            remember: true,
                          });
                      }}
                      className={`rounded-lg px-3 py-2.5 ${subtitleSelected === s.id ? "bg-accent/15" : ""}`}
                    >
                      <Text
                        className={
                          subtitleSelected === s.id ? "font-semibold text-accent" : "text-fg"
                        }
                      >
                        {s.label}
                      </Text>
                    </Pressable>
                  ))}
                  {CAN_PICK_OUTPUT && (outputOptions.length > 1 || outputChoice) ? (
                    <>
                      <Text className="mb-2 mt-4 text-base font-semibold text-fg">
                        {t("player.output.title")}
                      </Text>
                      {[null, ...outputOptions].map((o) => {
                        const selected = (o?.id ?? null) === outputChoice;
                        return (
                          <Pressable
                            key={o?.id ?? "auto"}
                            testID={`output-${o?.id ?? "auto"}`}
                            onPress={() => {
                              setSheet(null);
                              chooseAudioOutput(o?.id ?? null);
                            }}
                            className={`rounded-lg px-3 py-2.5 ${selected ? "bg-accent/15" : ""}`}
                          >
                            <Text className={selected ? "font-semibold text-accent" : "text-fg"}>
                              {o ? outputLabel(o) : t("player.output.auto")}
                            </Text>
                            {o?.absent ? (
                              <Text className="text-xs text-faint">
                                {t("player.output.absent")}
                              </Text>
                            ) : null}
                          </Pressable>
                        );
                      })}
                    </>
                  ) : null}
                </>
              ) : null}
            </ScrollView>
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
}

/**
 * The wait: an arc turning, filling its parent. Only shown past a short wait, so a brief
 * stall shows nothing; gone at once when the picture moves again.
 */
function Buffering({ track = false }: { track?: boolean }) {
  const turn = useRef(new Animated.Value(0)).current;
  const shown = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const spin = Animated.loop(
      Animated.timing(turn, {
        toValue: 1,
        duration: 1000,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    const fade = Animated.timing(shown, {
      toValue: 1,
      duration: 180,
      delay: 350,
      useNativeDriver: true,
    });
    spin.start();
    fade.start();
    return () => {
      spin.stop();
      fade.stop();
    };
  }, [turn, shown]);
  // In a 100 × 100 box: a quarter of the circle, rounded ends.
  const r = 46;
  const around = 2 * Math.PI * r;
  return (
    <Animated.View
      style={{
        flex: 1,
        opacity: shown,
        transform: [
          { rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] }) },
        ],
      }}
    >
      <Svg width="100%" height="100%" viewBox="0 0 100 100">
        {track ? (
          <Circle
            cx={50}
            cy={50}
            r={r}
            stroke="rgba(255,255,255,0.18)"
            strokeWidth={6}
            fill="none"
          />
        ) : null}
        <Circle
          cx={50}
          cy={50}
          r={r}
          stroke={COLORS.fg}
          strokeWidth={6}
          strokeLinecap="round"
          strokeDasharray={`${around * 0.26} ${around}`}
          fill="none"
        />
      </Svg>
    </Animated.View>
  );
}

/** Shown width of a timeline thumbnail. */
const THUMB_WIDTH = 176;

/** The picture at `at` ms above the seek bar, over the finger, kept inside the bar's ends. */
function SeekThumbnail({
  info,
  at,
  ratio,
  barWidth,
  width = THUMB_WIDTH,
  bottom = 56,
}: {
  info: Schemas["TrickplayInfo"];
  at: number;
  ratio: number;
  barWidth: number;
  /** Bigger on a TV, seen from the couch. */
  width?: number;
  /** Above the seek bar, from the bottom of the controls. */
  bottom?: number;
}) {
  const n = Math.min(info.count - 1, Math.max(0, Math.floor(at / info.interval_ms)));
  const perSheet = info.columns * info.rows;
  const sheet = info.sheets[Math.floor(n / perSheet)];
  const cell = n % perSheet;
  const scale = width / info.width;
  const height = info.height * scale;
  const left = Math.min(Math.max(0, ratio * barWidth - width / 2), barWidth - width);
  return (
    <View
      testID="seek-thumbnail"
      pointerEvents="none"
      className="absolute overflow-hidden rounded-lg border border-white/15 bg-black"
      style={{ left, bottom, width }}
    >
      <View style={{ width, height, overflow: "hidden" }}>
        {sheet ? (
          <Image
            source={{ uri: absolute(sheet) }}
            cachePolicy="memory-disk"
            style={{
              position: "absolute",
              width: info.columns * width,
              height: info.rows * height,
              left: -(cell % info.columns) * width,
              top: -Math.floor(cell / info.columns) * height,
            }}
          />
        ) : null}
      </View>
      <Text className="bg-black/85 py-1 text-center text-xs text-fg">{formatClock(at / 1000)}</Text>
    </View>
  );
}

/** A round button of the TV's controls (D128): amber under the remote. */
function TvRound({
  label,
  icon,
  onPress,
  preferred,
  testID,
  children,
}: {
  label: string;
  icon: (color: string) => ReactNode;
  onPress: () => void;
  preferred?: boolean;
  testID?: string;
  children?: ReactNode;
}) {
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      hasTVPreferredFocus={preferred}
      noRing
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPress={onPress}
      style={{
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: focused ? COLORS.accent : "rgba(244,244,246,0.14)",
        transform: focused ? [{ scale: 1.08 }] : undefined,
      }}
    >
      {icon(focused ? COLORS.accentInk : COLORS.fg)}
      {children}
    </Pressable>
  );
}

/** A button with its label, on the right of the TV's controls (D128). */
function TvPill({
  label,
  icon,
  onPress,
  testID,
}: {
  label: string;
  icon: (color: string) => ReactNode;
  onPress: () => void;
  testID?: string;
}) {
  const [focused, setFocused] = useState(false);
  const color = focused ? COLORS.accentInk : COLORS.fg;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      noRing
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPress={onPress}
      style={{
        height: 40,
        paddingHorizontal: 16,
        borderRadius: 20,
        flexDirection: "row",
        alignItems: "center",
        gap: 7,
        backgroundColor: focused ? COLORS.accent : "rgba(244,244,246,0.14)",
        transform: focused ? [{ scale: 1.05 }] : undefined,
      }}
    >
      {icon(color)}
      <Text style={{ color, fontSize: 13, fontWeight: "700" }}>{label}</Text>
    </Pressable>
  );
}
