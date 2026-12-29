//! Starting playback, serving media (direct or HLS) and subtitles.

use std::time::{Duration, Instant};

use axum::{
    Json,
    body::Body,
    extract::{Path, Query, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use tower::ServiceExt;
use tower_http::services::ServeFile;
use utoipa::{IntoParams, ToSchema};

use crate::{
    AppState,
    auth::{Admin, CurrentDevice},
    db::now,
    error::{ApiError, ApiResult},
    library::{
        media_info::{self, MediaInfo, TrackKind},
        scanner,
        versions::{self, Version},
    },
    playback::{
        self, Capabilities, ExternalSubtitle, Method, Quality, QualityOption, RememberedTracks,
        normalize_language,
        signing::Grant,
        subtitles,
        transcode::{TranscodeJob, VideoEncoder, valid_hls_file},
        trickplay,
    },
    userdata::{self, PlayableKind},
};

/// Signed media URLs stay valid long enough for a long movie with pauses.
const URL_LIFETIME_SECS: i64 = 12 * 3600;

#[derive(Deserialize, ToSchema)]
pub struct PlaybackRequest {
    pub kind: PlayableKind,
    pub id: i64,
    pub capabilities: Capabilities,
    /// Audio stream index chosen by the user. Omitted: the remembered or preferred one.
    pub audio_index: Option<i64>,
    /// `off`, `s<index>` (embedded) or `x<id>` (external file). Omitted: the remembered or
    /// preferred one.
    pub subtitle: Option<String>,
    /// Where to start, in ms. Omitted: the resume position.
    pub start_ms: Option<i64>,
    /// The user changed tracks: remember the choice for this movie, or the rest of the
    /// series. A track left out keeps the one remembered or preferred.
    #[serde(default)]
    pub remember: bool,
    /// Picture quality. Omitted: `max`.
    #[serde(default)]
    pub quality: Quality,
    /// The version (media file) to play, one of the item's `versions`; remembered for
    /// this user and item. Omitted: the one they chose last, else the largest.
    pub media_file_id: Option<i64>,
}

#[derive(Serialize, ToSchema)]
pub struct AudioOption {
    pub index: i64,
    pub language: Option<String>,
    pub title: Option<String>,
    pub codec: String,
    pub channels: Option<i64>,
    pub kind: TrackKind,
}

#[derive(Serialize, ToSchema)]
pub struct SubtitleChoice {
    pub id: String,
    pub language: Option<String>,
    pub title: Option<String>,
    pub kind: TrackKind,
    /// Image subtitles are burned into the video (triggers a transcode).
    pub text: bool,
    pub external: bool,
}

#[derive(Serialize, ToSchema)]
pub struct PlaybackInfo {
    pub method: Method,
    /// Direct: the file. Otherwise an HLS playlist (play with hls.js).
    pub url: String,
    pub hls: bool,
    /// HLS session, to stop it when leaving the player.
    pub session_id: Option<String>,
    /// HLS: media time at which the stream starts (its time 0). Direct: where to seek.
    pub start_ms: i64,
    pub duration_ms: Option<i64>,
    pub audio_tracks: Vec<AudioOption>,
    pub audio_index: Option<i64>,
    pub subtitles: Vec<SubtitleChoice>,
    pub subtitle: Option<String>,
    /// WebVTT for the selected text subtitle, timed for this stream.
    pub subtitle_url: Option<String>,
    pub next_episode_id: Option<i64>,
    /// The quality level of this stream.
    pub quality: Quality,
    /// What each level gives for this file, best first.
    pub qualities: Vec<QualityOption>,
    /// The version played.
    pub media_file_id: i64,
    /// The item's versions, largest first (a single one usually).
    pub versions: Vec<Version>,
}

struct MediaFile {
    id: i64,
    path: String,
    info: MediaInfo,
}

/// The file to play: the version asked for (then remembered), else the user's version.
async fn load_media_file(
    state: &AppState,
    user_id: i64,
    kind: PlayableKind,
    id: i64,
    requested: Option<i64>,
) -> ApiResult<MediaFile> {
    if let Some(media_file_id) = requested {
        versions::choose(&state.db, user_id, kind.as_str(), id, media_file_id).await?;
    }
    let file_id = versions::file_for(&state.db, Some(user_id), kind.as_str(), id)
        .await?
        .ok_or(ApiError::NotFound)?;
    let (path, probe): (String, Option<String>) =
        sqlx::query_as("SELECT path, probe_json FROM media_files WHERE id = ?")
            .bind(file_id)
            .fetch_one(&state.db)
            .await?;
    let probe = match probe {
        Some(json) => json,
        None => {
            // Not analyzed yet (new file): do it now.
            let full = state.config.media_dir.join(&path);
            let json = scanner::ffprobe(&state.config.ffprobe, &full)
                .await
                .map_err(|e| {
                    // ffprobe's message holds the file's full path on the server: logged only.
                    tracing::warn!(path, error = %e, "ffprobe failed");
                    ApiError::conflict("unreadable_file", "cannot read the file")
                })?;
            scanner::store_probe(&state.db, file_id, &json).await?;
            json
        }
    };
    let info = media_info::parse(&probe)?;
    Ok(MediaFile {
        id: file_id,
        path,
        info,
    })
}

/// Reading and saving a remembered track choice, for movies or series: (select, upsert).
macro_rules! remembered_sql {
    ($table:literal, $column:literal) => {
        (
            concat!(
                "SELECT audio_language, audio_kind, subtitle_language, subtitle_kind, subtitles_off
                 FROM ",
                $table,
                " WHERE user_id = ? AND ",
                $column,
                " = ?"
            ),
            concat!(
                "INSERT INTO ",
                $table,
                " (user_id, ",
                $column,
                ", audio_language, audio_kind,
                   subtitle_language, subtitle_kind, subtitles_off, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (user_id, ",
                $column,
                ") DO UPDATE SET
                   audio_language = excluded.audio_language, audio_kind = excluded.audio_kind,
                   subtitle_language = excluded.subtitle_language,
                   subtitle_kind = excluded.subtitle_kind,
                   subtitles_off = excluded.subtitles_off, updated_at = excluded.updated_at"
            ),
        )
    };
}

fn parse_kind(kind: Option<String>) -> Option<TrackKind> {
    match kind.as_deref() {
        Some("commentary") => Some(TrackKind::Commentary),
        Some("forced") => Some(TrackKind::Forced),
        Some("sdh") => Some(TrackKind::Sdh),
        Some("normal") => Some(TrackKind::Normal),
        _ => None,
    }
}

fn kind_str(kind: TrackKind) -> &'static str {
    match kind {
        TrackKind::Normal => "normal",
        TrackKind::Commentary => "commentary",
        TrackKind::Forced => "forced",
        TrackKind::Sdh => "sdh",
    }
}

#[utoipa::path(post, path = "/api/playback", tag = "playback", security(("bearer" = [])),
    request_body = PlaybackRequest,
    responses(
        (status = 200, body = PlaybackInfo),
        (status = 404, body = crate::error::ErrorBody),
        (status = 503, description = "`transcode_busy` (the server's transcode cap is reached) or `storage_full`", body = crate::error::ErrorBody)))]
pub async fn start(
    State(state): State<AppState>,
    current: CurrentDevice,
    Json(req): Json<PlaybackRequest>,
) -> ApiResult<Json<PlaybackInfo>> {
    let user = &current.user;
    let file = load_media_file(&state, user.id, req.kind, req.id, req.media_file_id).await?;
    // Opened from the item (resume, or start over) reads the latest state; a given time
    // is the same player restarting (D129).
    let fresh = matches!(req.start_ms, None | Some(0));
    userdata::note_open(&state.db, current.device_id, req.kind, req.id, fresh).await?;
    let info = &file.info;

    let external: Vec<(ExternalSubtitle, Option<String>)> = sqlx::query_as::<_, (i64, Option<String>, bool, bool, String)>(
        "SELECT id, language, forced, sdh, path FROM subtitle_files WHERE media_file_id = ? ORDER BY path",
    )
    .bind(file.id)
    .fetch_all(&state.db)
    .await?
    .into_iter()
    .map(|(id, language, forced, sdh, path)| {
        let kind = if forced {
            TrackKind::Forced
        } else if sdh {
            TrackKind::Sdh
        } else {
            TrackKind::Normal
        };
        let name = std::path::Path::new(&path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned());
        (ExternalSubtitle { id, language, kind }, name)
    })
    .collect();
    let external_only: Vec<ExternalSubtitle> = external.iter().map(|(x, _)| x.clone()).collect();
    let options = playback::subtitle_options(info, &external_only);

    let series_id: Option<i64> = match req.kind {
        PlayableKind::Episode => {
            sqlx::query_scalar("SELECT series_id FROM episodes WHERE id = ?")
                .bind(req.id)
                .fetch_optional(&state.db)
                .await?
        }
        PlayableKind::Movie => None,
    };

    // Tracks: what was chosen earlier for this movie or series, else the preferences; a
    // change asked now replaces its side only.
    let remembered_in = match (req.kind, series_id) {
        (_, Some(series_id)) => Some((
            remembered_sql!("series_track_preferences", "series_id"),
            series_id,
        )),
        (PlayableKind::Movie, None) => Some((
            remembered_sql!("movie_track_preferences", "movie_id"),
            req.id,
        )),
        (PlayableKind::Episode, None) => None,
    };
    let remembered = match remembered_in {
        Some(((select, _), item)) => sqlx::query_as::<
            _,
            (
                Option<String>,
                Option<String>,
                Option<String>,
                Option<String>,
                bool,
            ),
        >(select)
        .bind(user.id)
        .bind(item)
        .fetch_optional(&state.db)
        .await?
        .map(|(al, ak, sl, sk, off)| RememberedTracks {
            audio_language: al,
            audio_kind: parse_kind(ak),
            subtitle_language: sl,
            subtitle_kind: parse_kind(sk),
            subtitles_off: off,
        }),
        None => None,
    };
    let prefs = crate::routes::home::load_preferences(&state, user.id).await?;
    let general = prefs.general(playback::original_language(&state.db, req.kind, req.id).await?);
    // What is asked now goes over what was remembered, so the side left out follows it
    // (an audio track they don't understand brings subtitles).
    let mut wanted = remembered.unwrap_or_default();
    let asked_audio = req
        .audio_index
        .and_then(|i| info.audio.iter().find(|a| a.index == i));
    if let Some(audio) = asked_audio {
        wanted.audio_language = audio.language.as_deref().and_then(normalize_language);
        wanted.audio_kind = Some(audio.kind);
    }
    let asked_subtitle = match req.subtitle.as_deref() {
        Some("off") => Some(None),
        Some(id) => options.iter().find(|o| o.id == id).map(Some),
        None => None,
    };
    if let Some(subtitle) = asked_subtitle {
        wanted.subtitles_off = subtitle.is_none();
        wanted.subtitle_language = subtitle
            .and_then(|s| s.language.as_deref())
            .and_then(normalize_language);
        wanted.subtitle_kind = subtitle.map(|s| s.kind);
    }
    let (picked_audio, picked_subtitle) =
        playback::select_tracks(info, &options, &general, Some(&wanted));
    // The exact tracks asked for: another one of the same language may come first.
    let audio_index = asked_audio.map(|a| a.index).or(picked_audio);
    let subtitle_id = match asked_subtitle {
        Some(subtitle) => subtitle.map(|s| s.id.clone()),
        None => picked_subtitle,
    };

    // Remember a manual choice: for this movie, or the next episodes of the series.
    if req.remember
        && let Some(((_, upsert), item)) = remembered_in
    {
        let audio = audio_index.and_then(|i| info.audio.iter().find(|a| a.index == i));
        let subtitle = subtitle_id
            .as_ref()
            .and_then(|id| options.iter().find(|o| &o.id == id));
        sqlx::query(upsert)
            .bind(user.id)
            .bind(item)
            .bind(
                audio
                    .and_then(|a| a.language.as_deref())
                    .and_then(normalize_language),
            )
            .bind(audio.map(|a| kind_str(a.kind)))
            .bind(
                subtitle
                    .and_then(|s| s.language.as_deref())
                    .and_then(normalize_language),
            )
            .bind(subtitle.map(|s| kind_str(s.kind)))
            .bind(subtitle.is_none())
            .bind(now())
            .execute(&state.db)
            .await?;
    }

    let selected_subtitle = subtitle_id
        .as_ref()
        .and_then(|id| options.iter().find(|o| &o.id == id));
    let plan = playback::decide(
        info,
        &req.capabilities,
        audio_index,
        selected_subtitle,
        req.quality,
    );
    let qualities =
        playback::quality_options(info, &req.capabilities, audio_index, selected_subtitle);

    let resume: i64 = sqlx::query_scalar(
        "SELECT position_ms FROM user_item_data WHERE user_id = ? AND item_kind = ? AND item_id = ?",
    )
    .bind(user.id)
    .bind(req.kind.as_str())
    .bind(req.id)
    .fetch_optional(&state.db)
    .await?
    .unwrap_or(0);
    let start_ms = req.start_ms.unwrap_or(resume).max(0);
    // A copied video starts on a keyframe, and its sound with it (see `keyframe_start`).
    let start_ms = if matches!(plan.method, Method::Remux | Method::TranscodeAudio)
        && start_ms > 0
        && info.video.is_some()
    {
        playback::transcode::keyframe_start(
            &state.config.ffprobe,
            &state.config.media_dir.join(&file.path),
            start_ms,
        )
        .await
        .unwrap_or(start_ms)
    } else {
        start_ms
    };
    let expires = now() + URL_LIFETIME_SECS;

    let (mut url, hls, session_id) = if plan.method == Method::Direct {
        let token = state.signer.sign(Grant::File { f: file.id }, expires);
        (format!("/api/stream/{token}"), false, None)
    } else {
        let (encoder, gpu_filters) = match state.ffmpeg.read().await.as_ref() {
            Some(probe) if probe.working_encoders.iter().any(|e| e == "h264_nvenc") => {
                (VideoEncoder::Nvenc, probe.gpu_filters)
            }
            _ => (VideoEncoder::Software, false),
        };
        let gpu = info
            .video
            .as_ref()
            .filter(|_| gpu_filters)
            .map(playback::gpu::Source::of);
        let job = TranscodeJob {
            input: state.config.media_dir.join(&file.path),
            plan: plan.clone(),
            video_index: info.video.as_ref().map(|v| v.index),
            start_ms,
            encoder,
            gpu,
            source_width: info.video.as_ref().and_then(|v| v.width),
            source_hevc: info.video.as_ref().is_some_and(|v| v.codec == "hevc"),
        };
        let source_height = info.video.as_ref().and_then(|v| v.height);
        let session = state
            .transcodes
            .start(current.user.id, current.device_id, &job, source_height)
            .map_err(|e| {
                if e.is::<playback::transcode::NoSpace>() {
                    ApiError::unavailable("storage_full", e.to_string())
                } else if e.is::<playback::transcode::Busy>() {
                    ApiError::unavailable("transcode_busy", e.to_string())
                } else {
                    ApiError::Internal(e)
                }
            })?;
        (
            format!("/api/hls/{session}/index.m3u8"),
            true,
            Some(session),
        )
    };

    // Subtitles are timed against the stream: an HLS stream starts at `start_ms`.
    let offset = if hls { start_ms } else { 0 };
    let subtitle_url = selected_subtitle.filter(|s| s.text).and_then(|s| {
        let grant = if let Some(x) = s.id.strip_prefix('x') {
            Grant::External {
                x: x.parse().ok()?,
                o: offset,
            }
        } else {
            Grant::Subtitle {
                f: file.id,
                s: s.id.strip_prefix('s')?.parse().ok()?,
                o: offset,
            }
        };
        Some(format!(
            "/api/subtitles/{}",
            state.signer.sign(grant, expires)
        ))
    });

    // Apple's players only show subtitles listed inside an HLS stream (D88).
    if let (Some(session), Some(sub_url), true) =
        (&session_id, &subtitle_url, req.capabilities.hls_subtitles)
    {
        let language = selected_subtitle.and_then(|s| s.language.as_deref());
        let (master, subs) = playback::transcode::hls_playlists(
            sub_url,
            language,
            info.duration_ms.unwrap_or(0) - start_ms,
            plan.stream_kbps(info).unwrap_or(8_000),
        );
        state.transcodes.set_playlists(session, master, subs);
        url = format!("/api/hls/{session}/master.m3u8");
    }

    let next_episode_id = match req.kind {
        PlayableKind::Episode => {
            let (season, episode): (i64, i64) =
                sqlx::query_as("SELECT season_number, episode_number FROM episodes WHERE id = ?")
                    .bind(req.id)
                    .fetch_one(&state.db)
                    .await?;
            userdata::neighbours(&state.db, series_id.unwrap_or_default(), season, episode)
                .await?
                .1
        }
        PlayableKind::Movie => None,
    };

    let mut subtitles_list: Vec<SubtitleChoice> = external
        .iter()
        .map(|(x, name)| SubtitleChoice {
            id: format!("x{}", x.id),
            language: x.language.clone(),
            title: name.clone(),
            kind: x.kind,
            text: true,
            external: true,
        })
        .collect();
    subtitles_list.extend(info.subtitles.iter().map(|s| SubtitleChoice {
        id: format!("s{}", s.index),
        language: s.language.as_deref().and_then(normalize_language),
        title: s.title.clone(),
        kind: s.kind,
        text: s.text,
        external: false,
    }));

    Ok(Json(PlaybackInfo {
        method: plan.method,
        url,
        hls,
        session_id,
        start_ms,
        duration_ms: info.duration_ms,
        audio_tracks: info
            .audio
            .iter()
            .map(|a| AudioOption {
                index: a.index,
                language: a.language.as_deref().and_then(normalize_language),
                title: a.title.clone(),
                codec: a.codec.clone(),
                channels: a.channels,
                kind: a.kind,
            })
            .collect(),
        audio_index,
        subtitles: subtitles_list,
        subtitle: subtitle_id,
        subtitle_url,
        next_episode_id,
        quality: req.quality,
        qualities,
        media_file_id: file.id,
        versions: versions::list(&state.db, user.id, req.kind.as_str(), req.id).await?,
    }))
}

#[derive(Deserialize, ToSchema)]
pub struct StopRequest {
    pub session_id: String,
}

/// Stops an HLS session (leaving the player). Sessions also stop on their own when idle.
#[utoipa::path(post, path = "/api/playback/stop", tag = "playback", security(("bearer" = [])),
    request_body = StopRequest, responses((status = 204)))]
pub async fn stop(
    State(state): State<AppState>,
    current: CurrentDevice,
    Json(req): Json<StopRequest>,
) -> ApiResult<StatusCode> {
    if state.transcodes.owner(&req.session_id) == Some(current.device_id) {
        state.transcodes.stop(&req.session_id);
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, IntoParams)]
pub struct TrickplayQuery {
    pub kind: PlayableKind,
    pub id: i64,
    /// The version played (`PlaybackInfo.media_file_id`). Omitted: the user's version.
    pub media_file_id: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TrickplayStatus {
    Ready,
    /// Being made: ask again in a few seconds.
    Pending,
    /// This file has none.
    Unavailable,
}

/// Timeline thumbnails (D99): `count` pictures of `width` × `height`, one every
/// `interval_ms`, laid out `columns` × `rows` per sheet, left to right then top to bottom.
/// Thumbnail `n` (at `n × interval_ms`) is in sheet `n / (columns × rows)`.
#[derive(Serialize, ToSchema)]
pub struct TrickplayInfo {
    pub status: TrickplayStatus,
    pub interval_ms: i64,
    pub width: i64,
    pub height: i64,
    pub columns: i64,
    pub rows: i64,
    pub count: i64,
    /// Signed URLs of the sheets (JPEG), in order. Empty unless `ready`.
    pub sheets: Vec<String>,
}

/// The timeline thumbnails of a movie or episode. Asking for them makes them (and those
/// of the next episode) when missing.
#[utoipa::path(get, path = "/api/playback/trickplay", tag = "playback", security(("bearer" = [])),
    params(TrickplayQuery), responses((status = 200, body = TrickplayInfo), (status = 404)))]
pub async fn trickplay(
    State(state): State<AppState>,
    current: CurrentDevice,
    Query(q): Query<TrickplayQuery>,
) -> ApiResult<Json<TrickplayInfo>> {
    let user_id = current.user.id;
    let file: i64 = match q.media_file_id {
        Some(f) => {
            sqlx::query_scalar(
                "SELECT id FROM media_files WHERE id = ? AND item_kind = ? AND item_id = ?
               AND missing_since IS NULL",
            )
            .bind(f)
            .bind(q.kind.as_str())
            .bind(q.id)
            .fetch_optional(&state.db)
            .await?
        }
        None => versions::file_for(&state.db, Some(user_id), q.kind.as_str(), q.id).await?,
    }
    .ok_or(ApiError::NotFound)?;
    let status = state.trickplay.status(file).await?;
    // Ready by the time the next episode starts.
    if q.kind == PlayableKind::Episode {
        let next: Option<i64> = sqlx::query_scalar(
            "SELECT nxt.id FROM episodes cur
             JOIN episodes nxt ON nxt.series_id = cur.series_id
               AND (nxt.season_number, nxt.episode_number) > (cur.season_number, cur.episode_number)
             WHERE cur.id = ? AND EXISTS (SELECT 1 FROM media_files mf
               WHERE mf.item_kind = 'episode' AND mf.item_id = nxt.id AND mf.missing_since IS NULL)
             ORDER BY nxt.season_number, nxt.episode_number LIMIT 1",
        )
        .bind(q.id)
        .fetch_optional(&state.db)
        .await?;
        if let Some(next) = next
            && let Some(next) =
                versions::file_for(&state.db, Some(user_id), "episode", next).await?
        {
            state.trickplay.status(next).await?;
        }
    }
    let (status, count) = match status {
        trickplay::Status::Ready { count } => (TrickplayStatus::Ready, count),
        trickplay::Status::Pending => (TrickplayStatus::Pending, 0),
        trickplay::Status::Unavailable => (TrickplayStatus::Unavailable, 0),
    };
    let per_sheet = trickplay::COLUMNS * trickplay::ROWS;
    let token = state
        .signer
        .sign(Grant::Trickplay { t: file }, now() + URL_LIFETIME_SECS);
    Ok(Json(TrickplayInfo {
        status,
        interval_ms: trickplay::INTERVAL_MS,
        width: trickplay::WIDTH,
        height: trickplay::HEIGHT,
        columns: trickplay::COLUMNS,
        rows: trickplay::ROWS,
        count,
        sheets: (0..(count + per_sheet - 1) / per_sheet)
            .map(|n| format!("/api/trickplay/{token}/{n}.jpg"))
            .collect(),
    }))
}

/// Timeline thumbnails across the library (one file per movie or episode).
#[derive(Serialize, ToSchema)]
pub struct TrickplayOverview {
    pub videos: i64,
    pub ready: i64,
    /// No video, or ffmpeg failed on them.
    pub unavailable: i64,
    /// Not made yet, or made for an older version of the file.
    pub missing: i64,
    /// Files waiting in the queue.
    pub waiting: i64,
    /// The file being made, relative to the media folder.
    pub current: Option<String>,
}

#[utoipa::path(get, path = "/api/admin/trickplay", tag = "admin", security(("bearer" = [])),
    responses((status = 200, body = TrickplayOverview)))]
pub async fn trickplay_overview(
    State(state): State<AppState>,
    _: Admin,
) -> ApiResult<Json<TrickplayOverview>> {
    let trickplay::Counts {
        videos,
        ready,
        unavailable,
    } = state.trickplay.counts().await?;
    let queue = state.trickplay.queue_state();
    let current = match queue.current {
        Some(id) => {
            sqlx::query_scalar("SELECT path FROM media_files WHERE id = ?")
                .bind(id)
                .fetch_optional(&state.db)
                .await?
        }
        None => None,
    };
    Ok(Json(TrickplayOverview {
        videos,
        ready,
        unavailable,
        missing: videos - ready - unavailable,
        waiting: queue.waiting as i64,
        current,
    }))
}

#[derive(Deserialize, ToSchema)]
pub struct GenerateTrickplay {
    /// How many files to queue, newest first; all the missing ones when absent.
    pub count: Option<i64>,
}

#[derive(Serialize, ToSchema)]
pub struct TrickplayQueued {
    pub queued: i64,
}

/// Makes the missing timeline thumbnails in the background, one file at a time, after
/// what players wait for.
#[utoipa::path(post, path = "/api/admin/trickplay/generate", tag = "admin", security(("bearer" = [])),
    request_body = GenerateTrickplay, responses((status = 200, body = TrickplayQueued)))]
pub async fn generate_trickplay(
    State(state): State<AppState>,
    _: Admin,
    Json(req): Json<GenerateTrickplay>,
) -> ApiResult<Json<TrickplayQueued>> {
    let queued = state.trickplay.queue_missing(req.count).await?;
    Ok(Json(TrickplayQueued {
        queued: queued as i64,
    }))
}

/// Stops the batches: the files still waiting are dropped, the one being made finishes.
#[utoipa::path(delete, path = "/api/admin/trickplay/queue", tag = "admin", security(("bearer" = [])),
    responses((status = 204)))]
pub async fn stop_trickplay(State(state): State<AppState>, _: Admin) -> StatusCode {
    state.trickplay.clear_batch();
    StatusCode::NO_CONTENT
}

/// A sheet of timeline thumbnails.
#[utoipa::path(get, path = "/api/trickplay/{token}/{sheet}", tag = "playback",
    params(("token" = String, Path), ("sheet" = String, Path, description = "`<n>.jpg`")),
    responses((status = 200, content_type = "image/jpeg"), (status = 404)))]
pub async fn trickplay_sheet(
    State(state): State<AppState>,
    Path((token, sheet)): Path<(String, String)>,
    request: Request,
) -> ApiResult<Response> {
    let Some(Grant::Trickplay { t }) = state.signer.verify(&token, now()) else {
        return Err(ApiError::NotFound);
    };
    let n: u32 = sheet
        .strip_suffix(".jpg")
        .and_then(|n| n.parse().ok())
        .ok_or(ApiError::NotFound)?;
    let response = ServeFile::new(state.trickplay.dir(t).join(format!("{n}.jpg")))
        .oneshot(request)
        .await
        .map_err(|e| ApiError::Internal(anyhow::anyhow!("serving file: {e}")))?;
    let mut response = response.map(Body::new);
    // Sheets don't change for a given file version; a new version gets a new token anyway.
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("private, max-age=86400"),
    );
    Ok(response)
}

/// The original file, with HTTP Range support (seeking).
#[utoipa::path(get, path = "/api/stream/{token}", tag = "playback",
    params(("token" = String, Path)), responses((status = 200), (status = 206), (status = 404)))]
pub async fn stream(
    State(state): State<AppState>,
    Path(token): Path<String>,
    request: Request,
) -> ApiResult<Response> {
    let Some(Grant::File { f }) = state.signer.verify(&token, now()) else {
        return Err(ApiError::NotFound);
    };
    let path: String =
        sqlx::query_scalar("SELECT path FROM media_files WHERE id = ? AND missing_since IS NULL")
            .bind(f)
            .fetch_optional(&state.db)
            .await?
            .ok_or(ApiError::NotFound)?;
    let response = ServeFile::new(state.config.media_dir.join(path))
        .oneshot(request)
        .await
        .map_err(|e| ApiError::Internal(anyhow::anyhow!("serving file: {e}")))?;
    Ok(response.map(Body::new))
}

/// A subtitle as WebVTT. Extraction is cached; the time shift is applied per request.
#[utoipa::path(get, path = "/api/subtitles/{token}", tag = "playback",
    params(("token" = String, Path)), responses((status = 200, content_type = "text/vtt"), (status = 404)))]
pub async fn subtitle(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> ApiResult<Response> {
    let grant = state
        .signer
        .verify(&token, now())
        .ok_or(ApiError::NotFound)?;
    let (cache_name, input, stream, offset) = match grant {
        Grant::Subtitle { f, s, o } => {
            let path: String = sqlx::query_scalar("SELECT path FROM media_files WHERE id = ?")
                .bind(f)
                .fetch_optional(&state.db)
                .await?
                .ok_or(ApiError::NotFound)?;
            (format!("{f}_{s}"), path, Some((f, s)), o)
        }
        Grant::External { x, o } => {
            let path: String = sqlx::query_scalar("SELECT path FROM subtitle_files WHERE id = ?")
                .bind(x)
                .fetch_optional(&state.db)
                .await?
                .ok_or(ApiError::NotFound)?;
            (format!("x{x}"), path, None, o)
        }
        Grant::File { .. }
        | Grant::Variant { .. }
        | Grant::Trickplay { .. }
        | Grant::Book { .. } => {
            return Err(ApiError::NotFound);
        }
    };
    let input = state.config.media_dir.join(input);
    // The file's date is part of the name: a replaced movie or a corrected .srt must
    // not keep serving the subtitles of the old one.
    let modified = tokio::fs::metadata(&input)
        .await
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs());
    let dir = state.config.cache_dir.join("subtitles");
    let cache = dir.join(format!("{cache_name}_{modified}.vtt"));
    let vtt = match tokio::fs::read_to_string(&cache).await {
        Ok(vtt) => vtt,
        Err(_) => {
            // In a task of its own: reading a big file takes minutes, and it must go on
            // (and be kept) if this request gives up.
            let ffmpeg = state.config.ffmpeg.clone();
            let db = state.db.clone();
            tokio::spawn(async move {
                // One at a time per video file, as all its text tracks come out of one
                // read (D124): asking for another track meanwhile waits for that read
                // and finds it done.
                let lock_key = match stream {
                    Some((f, _)) => dir.join(format!("{f}_{modified}")),
                    None => cache.clone(),
                };
                let lock = subtitle_lock(&lock_key);
                let _guard = lock.lock().await;
                if let Ok(vtt) = tokio::fs::read_to_string(&cache).await {
                    return Ok(vtt);
                }
                tokio::fs::create_dir_all(&dir).await?;
                let Some((f, s)) = stream else {
                    let vtt = subtitles::to_webvtt(&ffmpeg, &input, None).await?;
                    write_cached(&cache, &vtt).await?;
                    return anyhow::Ok(vtt);
                };
                // Every text track of the file, the one asked for among them.
                let probe: Option<String> =
                    sqlx::query_scalar("SELECT probe_json FROM media_files WHERE id = ?")
                        .bind(f)
                        .fetch_optional(&db)
                        .await?
                        .flatten();
                let mut streams: Vec<i64> = probe
                    .and_then(|json| media_info::parse(&json).ok())
                    .map(|info| {
                        info.subtitles
                            .iter()
                            .filter(|t| t.text)
                            .map(|t| t.index)
                            .collect()
                    })
                    .unwrap_or_default();
                if !streams.contains(&s) {
                    streams = vec![s];
                }
                let vtts = subtitles::embedded_to_webvtt(&ffmpeg, &input, &streams, &dir).await;
                let mut asked = None;
                for (index, vtt) in streams.into_iter().zip(vtts) {
                    if index == s {
                        asked = Some(vtt);
                    } else if let Ok(vtt) = vtt {
                        let other = dir.join(format!("{f}_{index}_{modified}.vtt"));
                        // Not over one already there: it may be being read.
                        if tokio::fs::metadata(&other).await.is_err() {
                            write_cached(&other, &vtt).await?;
                        }
                    }
                }
                let vtt =
                    asked.unwrap_or_else(|| Err(anyhow::anyhow!("subtitle {s} not extracted")))?;
                write_cached(&cache, &vtt).await?;
                anyhow::Ok(vtt)
            })
            .await
            .map_err(anyhow::Error::from)?
            .map_err(ApiError::Internal)?
        }
    };
    Ok((
        [
            (header::CONTENT_TYPE, "text/vtt; charset=utf-8"),
            (header::CACHE_CONTROL, "private, max-age=3600"),
        ],
        subtitles::shift_webvtt(&vtt, offset),
    )
        .into_response())
}

/// A file of an HLS session. Waits for ffmpeg to produce it.
#[utoipa::path(get, path = "/api/hls/{session}/{file}", tag = "playback",
    params(("session" = String, Path), ("file" = String, Path)), responses((status = 200), (status = 404)))]
pub async fn hls(
    State(state): State<AppState>,
    Path((session, file)): Path<(String, String)>,
) -> ApiResult<Response> {
    if !valid_hls_file(&file) {
        return Err(ApiError::NotFound);
    }
    let dir = state.transcodes.touch(&session).ok_or(ApiError::NotFound)?;
    if file == "master.m3u8" || file == "subs.m3u8" {
        let playlist = state
            .transcodes
            .playlist(&session, &file)
            .ok_or(ApiError::NotFound)?;
        return Ok((
            [
                (header::CONTENT_TYPE, "application/vnd.apple.mpegurl"),
                (header::CACHE_CONTROL, "no-cache"),
            ],
            playlist,
        )
            .into_response());
    }
    let path = dir.join(&file);
    let is_playlist = file == "index.m3u8";
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        if let Ok(bytes) = tokio::fs::read(&path).await {
            // The playlist is only useful once it lists a segment.
            let ready = !is_playlist || bytes.windows(7).any(|w| w == b"#EXTINF");
            if ready {
                let content_type = match file.rsplit_once('.').map(|(_, e)| e) {
                    Some("m3u8") => "application/vnd.apple.mpegurl",
                    _ => "video/mp4",
                };
                let cache = if is_playlist {
                    "no-cache"
                } else {
                    "private, max-age=3600"
                };
                return Ok((
                    [
                        (header::CONTENT_TYPE, content_type),
                        (header::CACHE_CONTROL, cache),
                    ],
                    bytes,
                )
                    .into_response());
            }
        }
        if Instant::now() > deadline
            || (!state.transcodes.is_running(&session) && !state.transcodes.retry_on_cpu(&session))
        {
            return Err(ApiError::NotFound);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        state.transcodes.touch(&session);
    }
}

/// Write then rename: a concurrent reader never sees a partial file.
async fn write_cached(cache: &std::path::Path, vtt: &str) -> std::io::Result<()> {
    let tmp = cache.with_extension("tmp");
    tokio::fs::write(&tmp, vtt).await?;
    tokio::fs::rename(&tmp, cache).await
}

/// One lock per file being converted, so that two requests for its subtitles don't both
/// read the whole file.
fn subtitle_lock(cache: &std::path::Path) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    static LOCKS: std::sync::Mutex<
        Option<
            std::collections::HashMap<std::path::PathBuf, std::sync::Arc<tokio::sync::Mutex<()>>>,
        >,
    > = std::sync::Mutex::new(None);
    let mut locks = LOCKS.lock().unwrap();
    let locks = locks.get_or_insert_default();
    // Those nobody holds any more.
    locks.retain(|_, lock| std::sync::Arc::strong_count(lock) > 1);
    locks.entry(cache.to_owned()).or_default().clone()
}
