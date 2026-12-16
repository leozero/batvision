//! HLS transcoding sessions: one ffmpeg process per playing device, writing
//! fMP4 segments to the cache. A seek outside what's produced starts a new session.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use tokio::process::{Child, Command};

use super::{Method, Plan, gpu};

pub const SEGMENT_SECONDS: u32 = 6;
/// A session nobody fetched from for this long is stopped and deleted.
const IDLE_TIMEOUT: Duration = Duration::from_secs(120);
/// Once ffmpeg is done the player has the whole playlist and may fetch nothing for as
/// long as it's paused: the files only cost disk, so they wait much longer.
const FINISHED_IDLE_TIMEOUT: Duration = Duration::from_secs(6 * 60 * 60);
/// Room a new session needs on top of the reserve: a few minutes of a high-bitrate stream.
const START_HEADROOM: u64 = 2_000_000_000;

/// No session could start: the cache volume is down to its reserve, even after evicting
/// the finished sessions.
#[derive(Debug, thiserror::Error)]
#[error("not enough disk space for a new transcode")]
pub struct NoSpace;

/// No session could start: the server already runs as many ffmpeg as it allows.
#[derive(Debug, thiserror::Error)]
#[error("the server is already transcoding as much as it allows")]
pub struct Busy;

/// How many ffmpeg may run at once (finished sessions, which only hold files, don't
/// count). Each one can take a CPU core or an NVENC session, and devices sign in freely,
/// so without a cap one account could start enough of them to stall everyone's playback.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Per user: a new start stops that user's oldest running session.
    pub per_user: usize,
    /// For the whole server: a start beyond it is refused with [`Busy`].
    pub global: usize,
}

/// Which H.264 encoder to use when the video must be re-encoded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoEncoder {
    Nvenc,
    Software,
}

#[derive(Debug, Clone)]
pub struct TranscodeJob {
    pub input: PathBuf,
    pub plan: Plan,
    pub video_index: Option<i64>,
    pub start_ms: i64,
    pub encoder: VideoEncoder,
    /// Set when the server's GPU filters work (with NVENC): decode, scale and tone-map there.
    pub gpu: Option<gpu::Source>,
    pub source_width: Option<i64>,
    /// The source video is HEVC (it matters when it's copied as is).
    pub source_hevc: bool,
}

/// Where a session that copies the video really starts, near `start_ms` (ms).
///
/// A copied video can only start on a keyframe: ffmpeg keeps it from the one before
/// `-ss`, while the audio it converts starts at `-ss` exactly. Only an fMP4 edit list
/// then holds them apart, and Android's player ignores it: the sound came early by as
/// much as the keyframe gap, up to ten seconds. Started on the keyframe itself, both
/// tracks start together, and the player's clock and the subtitles count from there.
/// `None` when it can't be found (the asked time is used then).
pub async fn keyframe_start(ffprobe: &Path, input: &Path, start_ms: i64) -> Option<i64> {
    let run = Command::new(ffprobe)
        .args(["-v", "error", "-select_streams", "v:0", "-read_intervals"])
        // The same seek as ffmpeg's `-ss`: to the keyframe at or before it.
        .arg(format!("{:.3}%+#1", start_ms as f64 / 1000.0))
        .args([
            "-show_entries",
            "packet=pts_time,flags:format=start_time",
            "-of",
            "default=nw=1",
        ])
        .arg(input)
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .ok()?
        .ok()
        .filter(|o| o.status.success())?;
    parse_keyframe(&String::from_utf8_lossy(&out.stdout), start_ms)
}

/// The keyframe in `ffprobe`'s answer, in ms from the file's start, rounded up: `-ss`
/// then lands on it and not on the one before.
fn parse_keyframe(out: &str, start_ms: i64) -> Option<i64> {
    let field = |name: &str| {
        out.lines()
            .find_map(|l| l.strip_prefix(name)?.strip_prefix('='))
            .map(str::trim)
    };
    if !field("flags")?.starts_with('K') {
        return None;
    }
    let pts: f64 = field("pts_time")?.parse().ok()?;
    let origin: f64 = field("start_time")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0.0);
    let ms = ((pts - origin) * 1000.0).ceil() as i64;
    (0..=start_ms).contains(&ms).then_some(ms)
}

/// How far past a keyframe `-ss` goes for a copied video to start on it. When a video has
/// B-frames and its format seeks by decoding time (Matroska), ffmpeg seeks 3/23 s before
/// `-ss`: asked for the keyframe itself, it started on the one before, and the stream
/// began up to ten seconds before `start_ms`, the subtitles that much early.
const SEEK_MARGIN_MS: i64 = 131;

/// Output size for a source scaled to `height` (even width, like `scale=-2:h`).
fn scaled_size(width: i64, height: i64, target: i64) -> (i64, i64) {
    // ffprobe may report 0 (a damaged stream): keep 16:9 rather than divide by it.
    if height <= 0 || width <= 0 {
        return ((target * 16 / 9 / 2 * 2).max(2), target);
    }
    let w = (width as f64 * target as f64 / height as f64 / 2.0).round() as i64 * 2;
    (w.max(2), target)
}

pub const TONEMAP: &str = "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,\
tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv";

/// Maximum video bitrate for an output height, in kbit/s.
pub fn max_bitrate_kbps(height: i64) -> i64 {
    match height {
        h if h > 1440 => 25_000,
        h if h > 1080 => 16_000,
        h if h > 720 => 10_000,
        h if h > 480 => 5_000,
        _ => 2_500,
    }
}

/// ffmpeg arguments for a job writing into `out_dir`. Pure, for testing.
pub fn ffmpeg_args(job: &TranscodeJob, source_height: Option<i64>, out_dir: &Path) -> Vec<String> {
    let mut args: Vec<String> = ["-hide_banner", "-loglevel", "warning", "-nostdin", "-y"]
        .map(String::from)
        .to_vec();
    let plan = &job.plan;
    let video = job.video_index.map(|v| format!("0:{v}"));
    let encode_video = plan.method == Method::Transcode;
    // Burning subtitles in needs the output size up front (the overlay runs on the CPU).
    let out_size = match (job.source_width, source_height) {
        (Some(w), Some(h)) => Some(scaled_size(w, h, plan.max_height.unwrap_or(h).min(h))),
        _ => None,
    };
    let gpu = job
        .gpu
        .filter(|_| encode_video && job.encoder == VideoEncoder::Nvenc)
        .filter(|_| plan.burn_subtitle.is_none() || out_size.is_some());

    if let Some(source) = gpu {
        args.extend(gpu::input_args(source));
    }
    if job.start_ms > 0 {
        // A copied video starts on the keyframe `start_ms` names (see `keyframe_start`),
        // which ffmpeg only reaches when asked a little past it.
        let seek_ms = match (&video, encode_video) {
            (Some(_), false) => job.start_ms + SEEK_MARGIN_MS,
            _ => job.start_ms,
        };
        args.extend(["-ss".into(), format!("{:.3}", seek_ms as f64 / 1000.0)]);
    }
    args.extend(["-i".into(), job.input.to_string_lossy().into_owned()]);

    match (&video, encode_video) {
        (Some(v), true) if let Some(source) = gpu => {
            let graph = match (plan.burn_subtitle, out_size) {
                (Some(sub), Some((w, h))) => {
                    let size = format!("w={w}:h={h}");
                    format!(
                        "[{v}]{},hwdownload,format=yuv420p[main];\
                         [0:{sub}]scale={w}:{h}[sub];[main][sub]overlay=eof_action=pass[vout]",
                        gpu::chain(source, Some(&size), plan.tonemap)
                    )
                }
                _ => {
                    let size = plan.max_height.map(|h| format!("w=-2:h={h}"));
                    format!(
                        "[{v}]{}[vout]",
                        gpu::chain(source, size.as_deref(), plan.tonemap)
                    )
                }
            };
            args.extend([
                "-filter_complex".into(),
                graph,
                "-map".into(),
                "[vout]".into(),
            ]);
            video_encoder_args(&mut args, job, plan, source_height);
        }
        (Some(v), true) if plan.burn_subtitle.is_none() => {
            // Scaling first: tone mapping the smaller picture is much cheaper.
            let mut filters = Vec::new();
            if let Some(height) = plan.max_height {
                filters.push(format!("scale=-2:{height}"));
            }
            if plan.tonemap {
                filters.push(TONEMAP.to_owned());
            }
            filters.push("format=yuv420p".into());
            args.extend([
                "-filter_complex".into(),
                format!("[{v}]{}[vout]", filters.join(",")),
                "-map".into(),
                "[vout]".into(),
            ]);
            video_encoder_args(&mut args, job, plan, source_height);
        }
        (Some(v), true) => {
            let mut graph = String::new();
            let mut current = format!("[{v}]");
            if plan.tonemap {
                graph.push_str(&format!("{current}{TONEMAP}[tm];"));
                current = "[tm]".into();
            }
            if let Some(sub) = plan.burn_subtitle {
                graph.push_str(&format!("{current}[0:{sub}]overlay=eof_action=pass[ov];"));
                current = "[ov]".into();
            }
            let mut tail = Vec::new();
            if let Some(height) = plan.max_height {
                tail.push(format!("scale=-2:{height}"));
            }
            tail.push("format=yuv420p".into());
            graph.push_str(&format!("{current}{}[vout]", tail.join(",")));
            args.extend([
                "-filter_complex".into(),
                graph,
                "-map".into(),
                "[vout]".into(),
            ]);
            video_encoder_args(&mut args, job, plan, source_height);
        }
        (Some(v), false) => {
            args.extend(["-map".into(), v.clone(), "-c:v".into(), "copy".into()]);
            // Apple players only take HEVC tagged hvc1.
            if job.source_hevc {
                args.extend(["-tag:v".into(), "hvc1".into()]);
            }
        }
        (None, _) => {}
    }
    audio_and_hls_args(&mut args, plan, out_dir);
    args
}

fn video_encoder_args(
    args: &mut Vec<String>,
    job: &TranscodeJob,
    plan: &Plan,
    source_height: Option<i64>,
) {
    let height = plan.max_height.or(source_height).unwrap_or(1080);
    let rate = plan.video_kbps.unwrap_or_else(|| max_bitrate_kbps(height));
    let keyframes = format!("expr:gte(t,n_forced*{SEGMENT_SECONDS})");
    match job.encoder {
        VideoEncoder::Nvenc => args.extend(
            [
                "-c:v",
                "h264_nvenc",
                "-preset",
                "p4",
                "-tune",
                "hq",
                "-rc",
                "vbr",
                "-cq",
                "21",
                "-forced-idr",
                "1",
            ]
            .map(String::from),
        ),
        VideoEncoder::Software => args.extend(
            [
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "21",
                "-sc_threshold",
                "0",
            ]
            .map(String::from),
        ),
    }
    args.extend([
        "-maxrate".into(),
        format!("{rate}k"),
        "-bufsize".into(),
        format!("{}k", rate * 2),
        "-force_key_frames".into(),
        keyframes,
    ]);
}

fn audio_and_hls_args(args: &mut Vec<String>, plan: &Plan, out_dir: &Path) {
    if let Some(audio) = plan.audio_index {
        args.extend(["-map".into(), format!("0:{audio}")]);
        if plan.copy_audio {
            args.extend(["-c:a".into(), "copy".into()]);
        } else {
            args.extend(["-c:a", "aac", "-ac", "2", "-b:a"].map(String::from));
            args.push(format!("{}k", plan.audio_kbps));
        }
    }

    let dir = out_dir.to_string_lossy();
    args.extend(["-max_muxing_queue_size", "2048", "-f", "hls", "-hls_time"].map(String::from));
    args.push(SEGMENT_SECONDS.to_string());
    args.extend(
        [
            "-hls_list_size",
            "0",
            "-hls_playlist_type",
            "event",
            "-hls_segment_type",
            "fmp4",
            "-hls_fmp4_init_filename",
            "init.mp4",
            "-hls_flags",
            "independent_segments+temp_file",
            "-hls_segment_filename",
        ]
        .map(String::from),
    );
    args.push(format!("{dir}/seg%05d.m4s"));
    args.push(format!("{dir}/index.m3u8"));
}

struct Session {
    child: Child,
    dir: PathBuf,
    user_id: i64,
    device_id: i64,
    started_at: Instant,
    last_access: Instant,
    /// What ffmpeg was asked, while a failed GPU transcode can still be tried on the
    /// CPU (D57): taken once.
    cpu_fallback: Option<(TranscodeJob, Option<i64>)>,
    /// `master.m3u8` and `subs.m3u8`, for players that need subtitles inside the stream.
    playlists: Option<(String, String)>,
}

pub struct TranscodeManager {
    root: PathBuf,
    ffmpeg: PathBuf,
    /// Free space kept on the cache volume (`BATVISION_MIN_FREE_GB`).
    min_free_bytes: u64,
    limits: Limits,
    sessions: Mutex<HashMap<String, Session>>,
    /// Held for a whole `start`: two quick starts for one device (a double tap, a quality
    /// switch) would otherwise both see no previous session and leave two ffmpeg running.
    starting: Mutex<()>,
}

impl TranscodeManager {
    pub fn new(root: PathBuf, ffmpeg: PathBuf, min_free_bytes: u64, limits: Limits) -> Self {
        Self {
            root,
            ffmpeg,
            min_free_bytes,
            limits,
            sessions: Mutex::new(HashMap::new()),
            starting: Mutex::new(()),
        }
    }

    /// Deletes leftovers of a previous run (call once at startup).
    pub fn clean(&self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }

    /// Starts a session for `device_id`, stopping its previous one and, past the per-user
    /// cap, `user_id`'s oldest running one. Returns its id, or a [`Busy`] error when the
    /// server-wide cap is reached, or [`NoSpace`] when the cache volume is full.
    pub fn start(
        &self,
        user_id: i64,
        device_id: i64,
        job: &TranscodeJob,
        source_height: Option<i64>,
    ) -> anyhow::Result<String> {
        let _starting = self.starting.lock().unwrap();
        let previous: Vec<String> = self
            .sessions
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, s)| s.device_id == device_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in previous {
            self.stop(&id);
        }
        while let Some(oldest) = self.oldest_running_over(user_id, self.limits.per_user) {
            tracing::info!(session = %&oldest[..8], user_id, "transcodes per user capped: stopping the oldest");
            self.stop(&oldest);
        }
        if self.running(|_| true).len() >= self.limits.global {
            return Err(Busy.into());
        }
        if !self.make_room(START_HEADROOM) {
            return Err(NoSpace.into());
        }

        // The id is the only credential for the segments: make it unguessable.
        let id = crate::auth::crypto::random_token("");
        let dir = self.root.join(&id);
        std::fs::create_dir_all(&dir)?;
        let log = std::fs::File::create(dir.join("ffmpeg.log"))?;
        let args = ffmpeg_args(job, source_height, &dir);
        tracing::info!(session = %&id[..8], method = ?job.plan.method, "starting transcode");
        let child = Command::new(&self.ffmpeg)
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(log)
            .kill_on_drop(true)
            .spawn()?;
        self.sessions.lock().unwrap().insert(
            id.clone(),
            Session {
                child,
                dir,
                user_id,
                device_id,
                started_at: Instant::now(),
                last_access: Instant::now(),
                cpu_fallback: (job.plan.method == Method::Transcode
                    && (job.encoder == VideoEncoder::Nvenc || job.gpu.is_some()))
                .then(|| {
                    let mut cpu = job.clone();
                    cpu.encoder = VideoEncoder::Software;
                    cpu.gpu = None;
                    (cpu, source_height)
                }),
                playlists: None,
            },
        );
        Ok(id)
    }

    /// Ids and start times of the sessions whose ffmpeg still runs, among those `keep` picks.
    fn running(&self, keep: impl Fn(&Session) -> bool) -> Vec<(String, Instant)> {
        self.sessions
            .lock()
            .unwrap()
            .iter_mut()
            .filter(|(_, s)| keep(s))
            .filter_map(|(id, s)| {
                matches!(s.child.try_wait(), Ok(None)).then(|| (id.clone(), s.started_at))
            })
            .collect()
    }

    /// `user_id`'s oldest running session when they already run `cap` or more.
    fn oldest_running_over(&self, user_id: i64, cap: usize) -> Option<String> {
        let running = self.running(|s| s.user_id == user_id);
        if running.len() < cap {
            return None;
        }
        running
            .into_iter()
            .min_by_key(|(_, at)| *at)
            .map(|(id, _)| id)
    }

    /// Lists a WebVTT subtitle next to the stream (D88): see `hls_playlists`.
    pub fn set_playlists(&self, id: &str, master: String, subs: String) {
        if let Some(session) = self.sessions.lock().unwrap().get_mut(id) {
            session.playlists = Some((master, subs));
        }
    }

    /// `master.m3u8` or `subs.m3u8` of a session, when it has them.
    pub fn playlist(&self, id: &str, file: &str) -> Option<String> {
        let sessions = self.sessions.lock().unwrap();
        let (master, subs) = sessions.get(id)?.playlists.as_ref()?;
        match file {
            "master.m3u8" => Some(master.clone()),
            "subs.m3u8" => Some(subs.clone()),
            _ => None,
        }
    }

    /// The session's folder, marking it as in use.
    pub fn touch(&self, id: &str) -> Option<PathBuf> {
        let mut sessions = self.sessions.lock().unwrap();
        let session = sessions.get_mut(id)?;
        session.last_access = Instant::now();
        Some(session.dir.clone())
    }

    /// Whether ffmpeg is still producing segments for this session.
    pub fn is_running(&self, id: &str) -> bool {
        let mut sessions = self.sessions.lock().unwrap();
        sessions
            .get_mut(id)
            .is_some_and(|s| matches!(s.child.try_wait(), Ok(None)))
    }

    /// ffmpeg gave up before its first segment on a GPU transcode (a source the CUDA
    /// chain rejects, no NVENC session left): the same session starts again on the CPU.
    /// Returns whether it did.
    pub fn retry_on_cpu(&self, id: &str) -> bool {
        let mut sessions = self.sessions.lock().unwrap();
        let Some(session) = sessions.get_mut(id) else {
            return false;
        };
        let failed = matches!(session.child.try_wait(), Ok(Some(status)) if !status.success());
        if !failed || session.dir.join("seg00000.m4s").exists() {
            return false;
        }
        let Some((job, source_height)) = session.cpu_fallback.take() else {
            return false;
        };
        tracing::warn!(session = %&id[..8], "GPU transcode failed, retrying on the CPU");
        let spawned = std::fs::File::create(session.dir.join("ffmpeg.log")).and_then(|log| {
            Command::new(&self.ffmpeg)
                .args(ffmpeg_args(&job, source_height, &session.dir))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(log)
                .kill_on_drop(true)
                .spawn()
        });
        match spawned {
            Ok(child) => {
                session.child = child;
                session.last_access = Instant::now();
                true
            }
            Err(_) => false,
        }
    }

    /// Stops a session and deletes its files. The deletion (thousands of segments) runs
    /// in the background, once ffmpeg is gone, without holding the sessions' lock.
    pub fn stop(&self, id: &str) {
        let removed = self.sessions.lock().unwrap().remove(id);
        let Some(mut session) = removed else {
            return;
        };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn(async move {
                    let _ = session.child.kill().await;
                    let _ = tokio::fs::remove_dir_all(&session.dir).await;
                });
            }
            Err(_) => {
                let _ = session.child.start_kill();
                let _ = std::fs::remove_dir_all(&session.dir);
            }
        }
    }

    /// Frees the cache volume until `needed` bytes fit above the reserve, by deleting the
    /// finished sessions least recently used first: their players have what they fetched
    /// and ask for a new session if they come back. Returns whether it fits.
    fn make_room(&self, needed: u64) -> bool {
        loop {
            if crate::disk::fits(&self.root, needed, self.min_free_bytes) {
                return true;
            }
            let victim = {
                let mut sessions = self.sessions.lock().unwrap();
                sessions
                    .iter_mut()
                    .filter_map(|(id, s)| {
                        let finished = !matches!(s.child.try_wait(), Ok(None));
                        finished.then(|| (id.clone(), s.last_access))
                    })
                    .min_by_key(|(_, at)| *at)
                    .map(|(id, _)| id)
            };
            let Some(id) = victim else {
                return false;
            };
            tracing::warn!(session = %&id[..8], "cache volume low on space: deleting a finished transcode");
            // ffmpeg is done: the files can go now, so the next check sees the room.
            let removed = self.sessions.lock().unwrap().remove(&id);
            if let Some(session) = removed {
                let _ = std::fs::remove_dir_all(&session.dir);
            }
        }
    }

    /// Below the reserve with no finished session left to delete, a running one must go:
    /// the least recently fetched. Its player asks for a new session, refused until there
    /// is room again, rather than the disk filling up under the database.
    fn stop_one_running(&self) {
        let victim = self
            .sessions
            .lock()
            .unwrap()
            .iter()
            .min_by_key(|(_, s)| s.last_access)
            .map(|(id, _)| id.clone());
        if let Some(id) = victim {
            tracing::error!(session = %&id[..8], "cache volume full: stopping a running transcode");
            self.stop(&id);
        }
    }

    pub fn owner(&self, id: &str) -> Option<i64> {
        self.sessions.lock().unwrap().get(id).map(|s| s.device_id)
    }

    /// Stops sessions nobody fetches from anymore.
    pub fn spawn_reaper(self: Arc<Self>) {
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(30));
            loop {
                interval.tick().await;
                let idle: Vec<String> = self
                    .sessions
                    .lock()
                    .unwrap()
                    .iter_mut()
                    .filter_map(|(id, s)| {
                        let finished = !matches!(s.child.try_wait(), Ok(None));
                        let timeout = if finished {
                            FINISHED_IDLE_TIMEOUT
                        } else {
                            IDLE_TIMEOUT
                        };
                        (s.last_access.elapsed() > timeout).then(|| id.clone())
                    })
                    .collect();
                for id in idle {
                    tracing::info!(session = %&id[..8], "stopping idle transcode");
                    self.stop(&id);
                }
                // A copied stream is written at disk speed: a 40 GB remux lands in minutes.
                if !self.make_room(0) {
                    self.stop_one_running();
                }
            }
        });
    }
}

/// Whether `name` is a file an HLS session may serve.
/// A master playlist with the stream and one WebVTT subtitle covering its whole length,
/// for Apple's players, which ignore subtitles given beside an HLS stream (D88).
pub fn hls_playlists(
    subtitle_url: &str,
    language: Option<&str>,
    duration_ms: i64,
    bandwidth_kbps: i64,
) -> (String, String) {
    let language = language
        .map(|l| format!("LANGUAGE=\"{l}\","))
        .unwrap_or_default();
    let master = format!(
        "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n\
         #EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"subs\",NAME=\"Subtitles\",{language}DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI=\"subs.m3u8\"\n\
         #EXT-X-STREAM-INF:BANDWIDTH={},SUBTITLES=\"subs\"\nindex.m3u8\n",
        bandwidth_kbps.max(1) * 1000
    );
    let seconds = (duration_ms.max(1000) + 999) / 1000;
    let subs = format!(
        "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:{seconds}\n#EXT-X-MEDIA-SEQUENCE:0\n\
         #EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:{seconds}.0,\n{subtitle_url}\n#EXT-X-ENDLIST\n"
    );
    (master, subs)
}

pub fn valid_hls_file(name: &str) -> bool {
    name == "index.m3u8"
        || name == "master.m3u8"
        || name == "subs.m3u8"
        || name == "init.mp4"
        || (name.starts_with("seg")
            && name.ends_with(".m4s")
            && name[3..name.len() - 4].chars().all(|c| c.is_ascii_digit())
            && name.len() == 3 + 5 + 4)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(method: Method) -> TranscodeJob {
        TranscodeJob {
            input: "/media/Movie.mkv".into(),
            plan: Plan {
                method,
                audio_index: Some(2),
                copy_audio: method == Method::Remux,
                audio_kbps: 192,
                burn_subtitle: None,
                max_height: None,
                video_kbps: None,
                tonemap: false,
            },
            video_index: Some(0),
            start_ms: 0,
            encoder: VideoEncoder::Software,
            gpu: None,
            source_width: Some(1920),
            source_hevc: false,
        }
    }

    #[test]
    fn keyframe_from_ffprobe() {
        let out = "pts_time=10.000000\nflags=K__\nstart_time=0.000000\n";
        assert_eq!(parse_keyframe(out, 17_000), Some(10_000));
        // From the file's start, rounded up so that `-ss` doesn't fall before it.
        let out = "pts_time=12.0215\nflags=K__\nstart_time=0.021000\n";
        assert_eq!(parse_keyframe(out, 17_000), Some(12_001));
        // Not a keyframe, after the asked time, or nothing: the asked time stays.
        assert_eq!(parse_keyframe("pts_time=9\nflags=___\n", 17_000), None);
        assert_eq!(parse_keyframe("pts_time=20\nflags=K__\n", 17_000), None);
        assert_eq!(parse_keyframe("", 17_000), None);
    }

    fn joined(job: &TranscodeJob) -> String {
        ffmpeg_args(job, Some(1080), Path::new("/cache/s1")).join(" ")
    }

    #[test]
    fn remux_copies_both_streams() {
        let args = joined(&job(Method::Remux));
        assert!(args.contains("-map 0:0 -c:v copy"));
        assert!(args.contains("-map 0:2 -c:a copy"));
        assert!(args.contains("-hls_segment_type fmp4"));
        assert!(args.ends_with("/cache/s1/seg%05d.m4s /cache/s1/index.m3u8"));
        assert!(!args.contains("-ss"));
    }

    #[test]
    fn copied_video_is_sought_just_past_its_keyframe() {
        for method in [Method::Remux, Method::TranscodeAudio] {
            let mut j = job(method);
            j.start_ms = 316_250;
            assert!(joined(&j).contains("-ss 316.381 -i"), "{method:?}");
        }
        // Decoded, the video starts at `-ss` exactly.
        let mut j = job(Method::Transcode);
        j.start_ms = 316_250;
        assert!(joined(&j).contains("-ss 316.250 -i"));
    }

    #[test]
    fn audio_transcode_keeps_video() {
        let args = joined(&job(Method::TranscodeAudio));
        assert!(args.contains("-c:v copy"));
        assert!(args.contains("-c:a aac -ac 2 -b:a 192k"));
    }

    #[test]
    fn quality_level_caps_the_bitrate() {
        let mut j = job(Method::Transcode);
        j.plan.max_height = Some(480);
        j.plan.video_kbps = Some(1_000);
        j.plan.audio_kbps = 96;
        let args = joined(&j);
        assert!(args.contains("scale=-2:480"));
        assert!(args.contains("-maxrate 1000k -bufsize 2000k"));
        assert!(args.contains("-c:a aac -ac 2 -b:a 96k"));
    }

    #[test]
    fn full_transcode_with_nvenc_scale_burn_and_seek() {
        let mut j = job(Method::Transcode);
        j.encoder = VideoEncoder::Nvenc;
        j.plan.max_height = Some(720);
        j.plan.burn_subtitle = Some(6);
        j.start_ms = 90_500;
        let args = joined(&j);
        assert!(args.starts_with(
            "-hide_banner -loglevel warning -nostdin -y -ss 90.500 -i /media/Movie.mkv"
        ));
        assert!(args.contains(
            "[0:0][0:6]overlay=eof_action=pass[ov];[ov]scale=-2:720,format=yuv420p[vout]"
        ));
        assert!(args.contains("-map [vout]"));
        assert!(args.contains("-c:v h264_nvenc"));
        assert!(args.contains("-maxrate 5000k"));
        assert!(args.contains("-force_key_frames expr:gte(t,n_forced*6)"));
    }

    #[test]
    fn hdr_is_tone_mapped_before_burning_subtitles() {
        let mut j = job(Method::Transcode);
        j.plan.tonemap = true;
        j.plan.burn_subtitle = Some(6);
        let args = joined(&j);
        let tonemap = args.find("tonemap=").unwrap();
        let overlay = args.find("overlay").unwrap();
        assert!(tonemap < overlay);
        assert!(args.contains("-c:v libx264"));
    }

    #[test]
    fn cpu_scales_before_tone_mapping() {
        let mut j = job(Method::Transcode);
        j.plan.tonemap = true;
        j.plan.max_height = Some(720);
        assert!(joined(&j).contains(&format!("[0:0]scale=-2:720,{TONEMAP},format=yuv420p[vout]")));
    }

    fn gpu_job() -> TranscodeJob {
        let mut j = job(Method::Transcode);
        j.encoder = VideoEncoder::Nvenc;
        j.gpu = Some(gpu::Source {
            decode: true,
            deep: true,
        });
        j.plan.tonemap = true;
        j.plan.max_height = Some(720);
        j.start_ms = 5_000;
        j
    }

    #[test]
    fn gpu_decodes_scales_and_tone_maps() {
        let args = joined(&gpu_job());
        assert!(args.starts_with(
            "-hide_banner -loglevel warning -nostdin -y -init_hw_device cuda=cu:0 \
             -filter_hw_device cu -hwaccel cuda -hwaccel_device cu -hwaccel_output_format cuda \
             -ss 5.000 -i /media/Movie.mkv"
        ));
        assert!(args.contains(&format!(
            "-filter_complex [0:0]scale_cuda=w=-2:h=720:format=p010le,{}[vout]",
            gpu::TONEMAP
        )));
        assert!(args.contains("-c:v h264_nvenc"));
    }

    #[test]
    fn gpu_burns_subtitles_on_the_scaled_picture() {
        let mut j = gpu_job();
        j.plan.burn_subtitle = Some(6);
        let args = joined(&j);
        assert!(args.contains(&format!(
            "[0:0]scale_cuda=w=1280:h=720:format=p010le,{},hwdownload,format=yuv420p[main];\
             [0:6]scale=1280:720[sub];[main][sub]overlay=eof_action=pass[vout]",
            gpu::TONEMAP
        )));
        // Without the source size, the CPU filters burn them in.
        j.source_width = None;
        assert!(!joined(&j).contains("cuda"));
    }

    #[test]
    fn gpu_filters_need_nvenc() {
        let mut j = gpu_job();
        j.encoder = VideoEncoder::Software;
        assert!(!joined(&j).contains("cuda"));
        assert_eq!(scaled_size(3840, 1606, 720), (1722, 720));
    }

    /// A manager whose "ffmpeg" is a script that waits: sessions stay running.
    fn sleeping_manager(dir: &Path, per_user: usize, global: usize) -> TranscodeManager {
        use std::os::unix::fs::PermissionsExt;
        let ffmpeg = dir.join("ffmpeg");
        std::fs::write(&ffmpeg, "#!/bin/sh\nexec sleep 60\n").unwrap();
        std::fs::set_permissions(&ffmpeg, std::fs::Permissions::from_mode(0o755)).unwrap();
        TranscodeManager::new(
            dir.join("transcodes"),
            ffmpeg,
            0,
            Limits { per_user, global },
        )
    }

    #[tokio::test]
    async fn a_user_past_the_cap_loses_their_oldest_session() {
        let dir = tempfile::tempdir().unwrap();
        let manager = sleeping_manager(dir.path(), 2, 10);
        let job = job(Method::Transcode);
        let first = manager.start(1, 10, &job, None).unwrap();
        let second = manager.start(1, 11, &job, None).unwrap();
        let other_user = manager.start(2, 20, &job, None).unwrap();
        let third = manager.start(1, 12, &job, None).unwrap();
        assert!(manager.owner(&first).is_none(), "the oldest went");
        for id in [&second, &third, &other_user] {
            assert!(manager.is_running(id));
        }
    }

    #[tokio::test]
    async fn the_server_refuses_past_its_cap() {
        let dir = tempfile::tempdir().unwrap();
        let manager = sleeping_manager(dir.path(), 5, 2);
        let job = job(Method::Transcode);
        manager.start(1, 10, &job, None).unwrap();
        let second = manager.start(2, 20, &job, None).unwrap();
        let err = manager.start(3, 30, &job, None).unwrap_err();
        assert!(err.is::<Busy>());
        // A device replacing its own session doesn't need a free slot.
        let replaced = manager.start(2, 20, &job, None).unwrap();
        assert!(manager.owner(&second).is_none());
        assert!(manager.is_running(&replaced));
    }

    #[test]
    fn only_session_files_are_served() {
        assert!(valid_hls_file("index.m3u8"));
        assert!(valid_hls_file("master.m3u8"));
        assert!(valid_hls_file("subs.m3u8"));
        assert!(valid_hls_file("init.mp4"));
        assert!(valid_hls_file("seg00042.m4s"));
        assert!(!valid_hls_file("ffmpeg.log"));
        assert!(!valid_hls_file("../index.m3u8"));
        assert!(!valid_hls_file("seg1.m4s"));
    }
}
