mod common;

use std::{path::Path, process::Command, time::Duration};

use axum::http::{Method, StatusCode};
use common::{TestApp, test_config};
use serde_json::{Value, json};

struct Fixture {
    app: TestApp,
    admin: String,
    media: tempfile::TempDir,
    _cache: tempfile::TempDir,
}

fn ffmpeg_available() -> bool {
    Command::new("ffmpeg").arg("-version").output().is_ok()
        && Command::new("ffprobe").arg("-version").output().is_ok()
}

fn touch(root: &Path, relative: &str) {
    let full = root.join(relative);
    std::fs::create_dir_all(full.parent().unwrap()).unwrap();
    std::fs::write(full, b"fake").unwrap();
}

/// A real 4 s video. `container` is the file extension (mp4, mkv).
fn make_video(root: &Path, relative: &str, audio_codec: &str) {
    let full = root.join(relative);
    std::fs::create_dir_all(full.parent().unwrap()).unwrap();
    let status = Command::new("ffmpeg")
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=4:size=320x240:rate=25",
            "-f",
            "lavfi",
            "-i",
            "sine=duration=4",
            "-c:v",
            "libx264",
            "-g",
            "25",
            "-c:a",
            audio_codec,
            "-metadata:s:a:0",
            "language=eng",
            "-shortest",
        ])
        .arg(&full)
        .status()
        .unwrap();
    assert!(status.success());
}

async fn fixture() -> Fixture {
    let media = tempfile::tempdir().unwrap();
    let cache = tempfile::tempdir().unwrap();
    let mut config = test_config();
    config.media_dir = media.path().to_path_buf();
    config.cache_dir = cache.path().to_path_buf();
    let app = TestApp::with_config(config).await;
    let (admin, _) = app.ready_admin().await;
    Fixture {
        app,
        admin,
        media,
        _cache: cache,
    }
}

impl Fixture {
    async fn library(&self, kind: &str, path: &str) -> i64 {
        let (status, body) = self
            .app
            .post(
                "/api/admin/libraries",
                Some(&self.admin),
                json!({ "name": path, "kind": kind, "path": path }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        let id = body["id"].as_i64().unwrap();
        for _ in 0..1000 {
            if !self.app.state.scans.is_running(id) {
                return id;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("scan did not finish");
    }

    async fn get(&self, uri: &str) -> Value {
        let (status, body) = self.app.get(uri, Some(&self.admin)).await;
        assert_eq!(status, StatusCode::OK, "{uri}: {body}");
        body
    }

    async fn progress(&self, kind: &str, id: i64, position_ms: i64) -> Value {
        let (status, body) = self
            .app
            .post(
                "/api/progress",
                Some(&self.admin),
                json!({ "kind": kind, "id": id, "position_ms": position_ms }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    /// Opens a movie's player on the device of `token`, at `start_ms` (a restart) or not.
    async fn open_as(&self, token: &str, id: i64, start_ms: Option<i64>) {
        let mut body = json!({ "kind": "movie", "id": id, "capabilities": browser_caps() });
        if let Some(start) = start_ms {
            body["start_ms"] = json!(start);
        }
        let (status, info) = self.app.post("/api/playback", Some(token), body).await;
        assert_eq!(status, StatusCode::OK, "{info}");
    }

    /// Reports a movie's position from the device of `token`: (played, held).
    async fn report_as(&self, token: &str, id: i64, position_ms: i64) -> (bool, bool) {
        let (status, body) = self
            .app
            .post(
                "/api/progress",
                Some(token),
                json!({ "kind": "movie", "id": id, "position_ms": position_ms }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        (
            body["played"].as_bool().unwrap(),
            body["held"].as_bool().unwrap(),
        )
    }

    /// A movie's (position, played) for the user of `token`.
    async fn state_as(&self, token: &str, id: i64) -> (i64, bool) {
        let (_, movie) = self
            .app
            .get(&format!("/api/movies/{id}"), Some(token))
            .await;
        (
            movie["position_ms"].as_i64().unwrap(),
            movie["played"].as_bool().unwrap(),
        )
    }

    /// Moves every open and every stored state ten seconds back (times are in seconds).
    async fn ten_seconds_earlier(&self) {
        for query in [
            "UPDATE playback_opens SET opened_at = opened_at - 10",
            "UPDATE user_item_data SET updated_at = updated_at - 10",
        ] {
            sqlx::query(query)
                .execute(&self.app.state.db)
                .await
                .unwrap();
        }
    }

    /// Pretends every file lasts an hour (fake files can't be probed).
    async fn set_durations(&self) {
        sqlx::query("UPDATE media_files SET duration_ms = 3600000")
            .execute(&self.app.state.db)
            .await
            .unwrap();
    }

    async fn episodes(&self, series_id: i64, season: i64) -> Vec<Value> {
        self.get(&format!("/api/series/{series_id}/seasons/{season}"))
            .await
            .as_array()
            .unwrap()
            .clone()
    }
}

fn browser_caps() -> Value {
    json!({
        "containers": ["mp4", "webm"],
        "video_codecs": ["h264", "vp9", "av1"],
        "audio_codecs": ["aac", "mp3", "opus"],
        "max_height": 2160,
        "max_audio_channels": 6
    })
}

// ---- Progress and watched state -----------------------------------------------------------

#[tokio::test]
async fn progress_resume_and_played_at_90_percent() {
    let f = fixture().await;
    touch(f.media.path(), "Films/Heat (1995)/Heat.mkv");
    f.library("movies", "Films").await;
    f.set_durations().await;
    let id = f.get("/api/movies").await["items"][0]["id"]
        .as_i64()
        .unwrap();

    assert_eq!(f.progress("movie", id, 10_000).await["played"], false);
    assert_eq!(
        f.get(&format!("/api/movies/{id}")).await["position_ms"],
        0,
        "too early to resume"
    );

    f.progress("movie", id, 1_200_000).await;
    let movie = f.get(&format!("/api/movies/{id}")).await;
    assert_eq!(
        (movie["position_ms"].as_i64(), movie["played"].as_bool()),
        (Some(1_200_000), Some(false))
    );
    let home = f.get("/api/home").await;
    assert_eq!(home["continue_watching"][0]["id"], id);
    assert_eq!(home["hero"]["id"], id);

    assert_eq!(f.progress("movie", id, 3_300_000).await["played"], true);
    let movie = f.get(&format!("/api/movies/{id}")).await;
    assert_eq!(
        (movie["position_ms"].as_i64(), movie["played"].as_bool()),
        (Some(0), Some(true))
    );
    assert!(
        f.get("/api/home").await["continue_watching"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn progress_on_unknown_item_is_404() {
    let f = fixture().await;
    let (status, _) = f
        .app
        .post(
            "/api/progress",
            Some(&f.admin),
            json!({ "kind": "movie", "id": 999, "position_ms": 1 }),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn next_up_follows_the_series_and_skips_specials() {
    let f = fixture().await;
    for name in ["S01E01", "S01E02", "S02E01", "S00E01"] {
        let season = if name.starts_with("S00") {
            "Specials"
        } else {
            &format!("Season {}", &name[1..3])
        };
        touch(
            f.media.path(),
            &format!("Shows/Dark (2017)/{season}/Dark {name}.mkv"),
        );
    }
    f.library("series", "Shows").await;
    f.set_durations().await;
    let series_id = f.get("/api/series").await["items"][0]["id"]
        .as_i64()
        .unwrap();
    let s1 = f.episodes(series_id, 1).await;
    let s2 = f.episodes(series_id, 2).await;
    let (e1, e2, s2e1) = (
        s1[0]["id"].as_i64().unwrap(),
        s1[1]["id"].as_i64().unwrap(),
        s2[0]["id"].as_i64().unwrap(),
    );

    // Nothing watched: the play button starts S1E1, specials come last.
    assert_eq!(
        f.get(&format!("/api/series/{series_id}")).await["up_next"]["id"],
        e1
    );
    let seasons = f.get(&format!("/api/series/{series_id}")).await["seasons"].clone();
    assert_eq!(seasons[2]["season_number"], 0);

    f.progress("episode", e1, 3_500_000).await;
    let home = f.get("/api/home").await;
    assert_eq!(home["next_up"][0]["id"], e2);
    assert_eq!(home["next_up"][0]["title"], "Dark");
    assert_eq!(home["next_up"][0]["episode_number"], 2);

    f.progress("episode", e2, 600_000).await;
    assert_eq!(
        f.get(&format!("/api/series/{series_id}")).await["up_next"]["id"],
        e2,
        "in progress"
    );
    let home = f.get("/api/home").await;
    assert_eq!(home["continue_watching"][0]["id"], e2);
    assert!(home["next_up"].as_array().unwrap().is_empty());

    f.progress("episode", e2, 3_500_000).await;
    assert_eq!(
        f.get(&format!("/api/series/{series_id}")).await["up_next"]["id"],
        s2e1
    );

    let episode = f.get(&format!("/api/episodes/{e2}")).await;
    assert_eq!(episode["previous_episode_id"], e1);
    assert_eq!(episode["next_episode_id"], s2e1);
    let unplayed = f.get("/api/series").await["items"][0]["unplayed_count"].clone();
    assert_eq!(unplayed, 2);
}

#[tokio::test]
async fn an_episode_abandoned_early_stays_next_up() {
    let f = fixture().await;
    touch(
        f.media.path(),
        "Shows/Dark (2017)/Season 01/Dark S01E01.mkv",
    );
    touch(
        f.media.path(),
        "Shows/Dark (2017)/Season 01/Dark S01E02.mkv",
    );
    touch(
        f.media.path(),
        "Shows/Dark (2017)/Season 01/Dark S01E03.mkv",
    );
    f.library("series", "Shows").await;
    f.set_durations().await;
    let series_id = f.get("/api/series").await["items"][0]["id"]
        .as_i64()
        .unwrap();
    let episodes = f.episodes(series_id, 1).await;
    let (e1, e2) = (
        episodes[0]["id"].as_i64().unwrap(),
        episodes[1]["id"].as_i64().unwrap(),
    );

    f.progress("episode", e1, 3_500_000).await;
    // E2 opened for a few seconds only: too early to resume, but still next.
    f.progress("episode", e2, 5_000).await;
    assert_eq!(f.get("/api/home").await["next_up"][0]["id"], e2);
    assert_eq!(
        f.get(&format!("/api/series/{series_id}")).await["up_next"]["id"],
        e2
    );
}

#[tokio::test]
async fn mark_series_and_items_as_played() {
    let f = fixture().await;
    touch(
        f.media.path(),
        "Shows/Dark (2017)/Season 01/Dark S01E01.mkv",
    );
    touch(
        f.media.path(),
        "Shows/Dark (2017)/Season 01/Dark S01E02.mkv",
    );
    f.library("series", "Shows").await;
    let series_id = f.get("/api/series").await["items"][0]["id"]
        .as_i64()
        .unwrap();

    let (status, _) = f
        .app
        .request(
            Method::PUT,
            &format!("/api/played/series/{series_id}"),
            Some(&f.admin),
            Some(json!({ "played": true })),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(
        f.episodes(series_id, 1)
            .await
            .iter()
            .all(|e| e["played"] == true)
    );
    assert_eq!(f.get("/api/series").await["items"][0]["unplayed_count"], 0);

    let e1 = f.episodes(series_id, 1).await[0]["id"].as_i64().unwrap();
    f.app
        .request(
            Method::PUT,
            &format!("/api/played/episode/{e1}"),
            Some(&f.admin),
            Some(json!({ "played": false })),
        )
        .await;
    assert_eq!(f.episodes(series_id, 1).await[0]["played"], false);

    let (status, _) = f
        .app
        .request(
            Method::PUT,
            "/api/played/movie/999",
            Some(&f.admin),
            Some(json!({ "played": true })),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn progress_is_per_user() {
    let f = fixture().await;
    touch(f.media.path(), "Films/Heat (1995)/Heat.mkv");
    f.library("movies", "Films").await;
    let id = f.get("/api/movies").await["items"][0]["id"]
        .as_i64()
        .unwrap();
    f.progress("movie", id, 900_000).await;
    let alice = f.app.create_user(&f.admin, "alice").await;
    let (_, movie) = f.app.get(&format!("/api/movies/{id}"), Some(&alice)).await;
    assert_eq!(movie["position_ms"], 0);
}

/// A player left open on a tablet doesn't undo a watch made since on the TV, until it is
/// really watched again (D129).
#[tokio::test]
async fn a_player_left_open_does_not_overwrite_a_newer_watch() {
    if !ffmpeg_available() {
        return;
    }
    let f = fixture().await;
    make_video(f.media.path(), "Films/Clip (2020)/Clip.mp4", "aac");
    f.library("movies", "Films").await;
    f.set_durations().await;
    let id = f.get("/api/movies").await["items"][0]["id"]
        .as_i64()
        .unwrap();
    let tablet = f.app.create_user(&f.admin, "leo").await;
    let tv = f.app.login_token("leo").await;

    // The tablet watches 20 minutes, then is left open.
    f.open_as(&tablet, id, None).await;
    assert_eq!(f.report_as(&tablet, id, 1_200_000).await, (false, false));
    f.ten_seconds_earlier().await;
    // The TV takes over and finishes the movie.
    f.open_as(&tv, id, None).await;
    assert_eq!(f.report_as(&tv, id, 3_300_000).await, (true, false));
    assert_eq!(f.state_as(&tablet, id).await, (0, true));

    // The tablet wakes up: its reports, a restart of its player included, change nothing.
    assert_eq!(f.report_as(&tablet, id, 1_200_000).await, (true, true));
    f.open_as(&tablet, id, Some(1_200_000)).await;
    assert_eq!(f.report_as(&tablet, id, 1_215_000).await, (true, true));
    assert_eq!(f.state_as(&tablet, id).await, (0, true));

    // Watched on for 30 s, the tablet takes over: the latest watch wins.
    assert_eq!(f.report_as(&tablet, id, 1_230_000).await, (false, false));
    assert_eq!(f.state_as(&tablet, id).await, (1_230_000, true));
    assert_eq!(f.report_as(&tablet, id, 1_240_000).await, (false, false));

    // Opened again from the movie, the TV reads that state and records at once.
    f.ten_seconds_earlier().await;
    f.open_as(&tv, id, None).await;
    assert_eq!(f.report_as(&tv, id, 1_300_000).await, (false, false));
    assert_eq!(f.state_as(&tv, id).await, (1_300_000, true));
}

#[tokio::test]
async fn search_matches_titles() {
    let f = fixture().await;
    touch(f.media.path(), "Films/Heat (1995)/Heat.mkv");
    touch(f.media.path(), "Films/Ronin (1998)/Ronin.mkv");
    touch(
        f.media.path(),
        "Shows/Heathers (2018)/Season 01/Heathers S01E01.mkv",
    );
    f.library("movies", "Films").await;
    f.library("series", "Shows").await;
    let results = f.get("/api/search?q=hea").await;
    assert_eq!(results["movies"].as_array().unwrap().len(), 1);
    assert_eq!(results["movies"][0]["title"], "Heat");
    assert_eq!(results["series"][0]["title"], "Heathers");
    assert!(
        f.get("/api/search?q=h").await["movies"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(
        f.get("/api/search?q=%25").await["movies"]
            .as_array()
            .unwrap()
            .is_empty(),
        "% is literal"
    );
}

#[tokio::test]
async fn track_preferences_roundtrip_and_validation() {
    let f = fixture().await;
    let prefs = f.get("/api/me/preferences").await;
    assert_eq!(prefs["subtitle_mode"], "foreign");
    // By default, the account's language.
    assert_eq!(prefs["spoken_languages"], json!(["fre"]));
    assert_eq!(prefs["prefer_dub"], false);
    let put = |body: Value| {
        f.app.request(
            Method::PUT,
            "/api/me/preferences",
            Some(&f.admin),
            Some(body),
        )
    };
    let (status, saved) = put(json!({ "spoken_languages": ["fr", "eng", "fre"],
        "prefer_dub": true, "subtitle_mode": "always" }))
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        saved["spoken_languages"],
        json!(["fre", "eng"]),
        "normalized, once each"
    );
    assert_eq!(
        (&saved["prefer_dub"], &saved["subtitle_mode"]),
        (&json!(true), &json!("always"))
    );
    for bad in [json!(["English"]), json!([])] {
        let (status, _) = put(json!({ "spoken_languages": bad, "prefer_dub": false,
            "subtitle_mode": "never" }))
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    // Apps before 0.9 send the old fields: the languages stay.
    let (status, saved) = put(
        json!({ "audio_language": "original", "subtitle_language": "fre",
        "subtitle_mode": "foreign" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["spoken_languages"], json!(["fre", "eng"]));
    assert_eq!(saved["subtitle_mode"], "foreign");
}

// ---- Real playback (needs ffmpeg) ---------------------------------------------------------

#[tokio::test]
async fn mp4_plays_directly_with_range_requests() {
    if !ffmpeg_available() {
        return;
    }
    let f = fixture().await;
    make_video(f.media.path(), "Films/Clip (2020)/Clip.mp4", "aac");
    f.library("movies", "Films").await;
    let id = f.get("/api/movies").await["items"][0]["id"]
        .as_i64()
        .unwrap();

    let (status, info) = f
        .app
        .post(
            "/api/playback",
            Some(&f.admin),
            json!({ "kind": "movie", "id": id, "capabilities": browser_caps() }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{info}");
    assert_eq!(info["method"], "direct");
    assert_eq!(info["hls"], false);
    assert_eq!(info["audio_tracks"][0]["language"], "eng");
    let url = info["url"].as_str().unwrap();

    let (status, headers, _) = f
        .app
        .request_with_headers(Method::GET, url, &[("range", "bytes=0-99")], None)
        .await;
    assert_eq!(status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(headers["content-length"], "100");

    // A forged token is refused.
    let (status, _) = f.app.get(&format!("{url}x"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Every level is described; a file lighter than SOS still plays directly.
    assert_eq!(info["quality"], "max");
    let levels: Vec<&str> = info["qualities"]
        .as_array()
        .unwrap()
        .iter()
        .map(|q| q["quality"].as_str().unwrap())
        .collect();
    assert_eq!(levels, ["max", "medium", "low", "sos"]);
    assert_eq!(info["qualities"][3]["height"], 240);
    assert_eq!(info["qualities"][3]["original"], true);
    let (status, info) = f
        .app
        .post(
            "/api/playback",
            Some(&f.admin),
            json!({ "kind": "movie", "id": id, "capabilities": browser_caps(), "quality": "sos" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{info}");
    assert_eq!(
        (&info["method"], &info["quality"]),
        (&json!("direct"), &json!("sos"))
    );
}

#[tokio::test]
async fn mkv_is_remuxed_to_hls_and_sidecar_subtitles_become_webvtt() {
    if !ffmpeg_available() {
        return;
    }
    let f = fixture().await;
    make_video(f.media.path(), "Films/Clip (2020)/Clip.mkv", "aac");
    std::fs::write(
        f.media.path().join("Films/Clip (2020)/Clip.fr.srt"),
        "1\n00:00:01,000 --> 00:00:02,500\nBonjour\n\n2\n00:00:03,000 --> 00:00:03,500\nAu revoir\n",
    )
    .unwrap();
    f.library("movies", "Films").await;
    let id = f.get("/api/movies").await["items"][0]["id"]
        .as_i64()
        .unwrap();

    let (status, info) = f
        .app
        .post(
            "/api/playback",
            Some(&f.admin),
            json!({ "kind": "movie", "id": id, "capabilities": browser_caps(), "start_ms": 2000 }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{info}");
    assert_eq!(info["method"], "remux");
    assert_eq!(info["hls"], true);
    assert_eq!(info["start_ms"], 2000);
    // French subtitles chosen automatically: the admin's language is fr-FR, the audio English.
    assert_eq!(info["subtitles"][0]["external"], true);
    assert_eq!(info["subtitle"], info["subtitles"][0]["id"]);

    let playlist_url = info["url"].as_str().unwrap();
    let (status, headers, _) = f
        .app
        .request_with_headers(Method::GET, playlist_url, &[], None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["content-type"], "application/vnd.apple.mpegurl");
    let base = playlist_url.trim_end_matches("index.m3u8");
    let (status, _, _) = f
        .app
        .request_with_headers(Method::GET, &format!("{base}init.mp4"), &[], None)
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = f
        .app
        .request_with_headers(Method::GET, &format!("{base}ffmpeg.log"), &[], None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "only HLS files are served");

    // Subtitles are shifted by the 2 s start offset.
    let (status, vtt) = f
        .app
        .get(info["subtitle_url"].as_str().unwrap(), None)
        .await;
    assert_eq!(status, StatusCode::OK);
    let vtt = vtt.as_str().unwrap();
    assert!(vtt.starts_with("WEBVTT"), "{vtt}");
    assert!(
        vtt.contains("00:00:00.000 --> 00:00:00.500\nBonjour"),
        "{vtt}"
    );
    assert!(
        vtt.contains("00:00:01.000 --> 00:00:01.500\nAu revoir"),
        "{vtt}"
    );

    let session = info["session_id"].as_str().unwrap();
    let (status, _) = f
        .app
        .post(
            "/api/playback/stop",
            Some(&f.admin),
            json!({ "session_id": session }),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, _) = f
        .app
        .request_with_headers(Method::GET, playlist_url, &[], None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn apple_players_get_the_subtitles_inside_the_hls_stream() {
    if !ffmpeg_available() {
        return;
    }
    let f = fixture().await;
    make_video(f.media.path(), "Films/Clip (2020)/Clip.mkv", "aac");
    std::fs::write(
        f.media.path().join("Films/Clip (2020)/Clip.fr.srt"),
        "1\n00:00:01,000 --> 00:00:02,500\nBonjour\n",
    )
    .unwrap();
    f.library("movies", "Films").await;
    let id = f.get("/api/movies").await["items"][0]["id"]
        .as_i64()
        .unwrap();
    let mut caps = browser_caps();
    caps["hls_subtitles"] = json!(true);

    let (status, info) = f
        .app
        .post(
            "/api/playback",
            Some(&f.admin),
            json!({ "kind": "movie", "id": id, "capabilities": caps }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{info}");
    assert_eq!(info["hls"], true);
    let master_url = info["url"].as_str().unwrap();
    assert!(master_url.ends_with("/master.m3u8"), "{master_url}");

    let (status, master) = f.app.get(master_url, None).await;
    assert_eq!(status, StatusCode::OK);
    let master = master.as_str().unwrap();
    assert!(master.contains("TYPE=SUBTITLES"), "{master}");
    assert!(master.contains("URI=\"subs.m3u8\""), "{master}");
    assert!(
        master.contains("SUBTITLES=\"subs\"\nindex.m3u8"),
        "{master}"
    );

    let base = master_url.trim_end_matches("master.m3u8");
    let (status, subs) = f.app.get(&format!("{base}subs.m3u8"), None).await;
    assert_eq!(status, StatusCode::OK);
    let subs = subs.as_str().unwrap();
    assert!(
        subs.contains(info["subtitle_url"].as_str().unwrap()),
        "{subs}"
    );
    assert!(subs.contains("#EXT-X-ENDLIST"), "{subs}");
    let (status, _, _) = f
        .app
        .request_with_headers(Method::GET, &format!("{base}index.m3u8"), &[], None)
        .await;
    assert_eq!(status, StatusCode::OK);

    // Other clients keep the plain playlist and the WebVTT beside it.
    let (_, info) = f
        .app
        .post(
            "/api/playback",
            Some(&f.admin),
            json!({ "kind": "movie", "id": id, "capabilities": browser_caps() }),
        )
        .await;
    assert!(info["url"].as_str().unwrap().ends_with("/index.m3u8"));
}

#[tokio::test]
async fn unsupported_audio_is_transcoded_and_choices_are_remembered_per_series() {
    if !ffmpeg_available() {
        return;
    }
    let f = fixture().await;
    for e in ["S01E01", "S01E02"] {
        make_video(
            f.media.path(),
            &format!("Shows/Clip (2020)/Season 01/Clip {e}.mp4"),
            "ac3",
        );
    }
    f.library("series", "Shows").await;
    let series_id = f.get("/api/series").await["items"][0]["id"]
        .as_i64()
        .unwrap();
    let episodes = f.episodes(series_id, 1).await;
    let (e1, e2) = (
        episodes[0]["id"].as_i64().unwrap(),
        episodes[1]["id"].as_i64().unwrap(),
    );

    let (_, info) = f
        .app
        .post(
            "/api/playback",
            Some(&f.admin),
            json!({ "kind": "episode", "id": e1, "capabilities": browser_caps() }),
        )
        .await;
    assert_eq!(info["method"], "transcode_audio", "{info}");
    assert_eq!(info["next_episode_id"], e2);

    // The user turns subtitles off on E1 (there are none anyway): remembered for E2.
    let (_, info) = f
        .app
        .post(
            "/api/playback",
            Some(&f.admin),
            json!({ "kind": "episode", "id": e1, "capabilities": browser_caps(),
                    "audio_index": 1, "subtitle": "off", "remember": true }),
        )
        .await;
    assert_eq!(info["subtitle"], Value::Null);
    let stored: (bool,) =
        sqlx::query_as("SELECT subtitles_off FROM series_track_preferences WHERE series_id = ?")
            .bind(series_id)
            .fetch_one(&f.app.state.db)
            .await
            .unwrap();
    assert!(stored.0);
    f.app
        .state
        .transcodes
        .stop(info["session_id"].as_str().unwrap());
}

#[tokio::test]
async fn timeline_thumbnails_are_made_on_first_request() {
    if !ffmpeg_available() {
        return;
    }
    let f = fixture().await;
    make_video(f.media.path(), "Films/Clip (2020)/Clip.mp4", "aac");
    f.library("movies", "Films").await;
    let id = f.get("/api/movies").await["items"][0]["id"]
        .as_i64()
        .unwrap();
    let uri = format!("/api/playback/trickplay?kind=movie&id={id}");

    // The worker isn't running yet: the request queues them.
    let first = f.get(&uri).await;
    assert_eq!(first["status"], "pending");
    assert_eq!(first["sheets"], json!([]));
    f.app.state.trickplay.clone().spawn();

    let mut info = Value::Null;
    for _ in 0..300 {
        info = f.get(&uri).await;
        if info["status"] != "pending" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(info["status"], "ready", "{info}");
    assert_eq!(
        (
            &info["width"],
            &info["height"],
            &info["columns"],
            &info["rows"]
        ),
        (&json!(320), &json!(180), &json!(10), &json!(10))
    );
    assert_eq!(info["interval_ms"], 10_000);
    assert_eq!(info["count"], 1, "4 s: one thumbnail");
    let sheets = info["sheets"].as_array().unwrap();
    assert_eq!(sheets.len(), 1);

    let url = sheets[0].as_str().unwrap();
    let (status, headers, _) = f
        .app
        .request_with_headers(Method::GET, url, &[], None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["content-type"], "image/jpeg");
    assert!(
        headers["cache-control"]
            .to_str()
            .unwrap()
            .contains("max-age")
    );
    let file = std::fs::read_dir(f._cache.path().join("trickplay"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path()
        .join("0.jpg");
    let jpeg = std::fs::read(file).unwrap();
    assert!(jpeg.starts_with(&[0xFF, 0xD8]), "a JPEG");

    // Only that file's sheets: no other names, no forged tokens.
    let (status, _, _) = f
        .app
        .request_with_headers(Method::GET, &url.replace("0.jpg", "../x"), &[], None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = f.app.get(&url.replace("/0.jpg", "x/0.jpg"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn admins_make_the_missing_thumbnails_in_batches() {
    if !ffmpeg_available() {
        return;
    }
    let f = fixture().await;
    make_video(f.media.path(), "Films/One (2020)/One.mp4", "aac");
    make_video(f.media.path(), "Films/Two (2021)/Two.mp4", "aac");
    f.library("movies", "Films").await;
    let overview = f.get("/api/admin/trickplay").await;
    assert_eq!(
        (
            &overview["videos"],
            &overview["ready"],
            &overview["missing"]
        ),
        (&json!(2), &json!(0), &json!(2))
    );

    // Queued, then stopped before the worker starts: nothing is left waiting.
    let (_, body) = f
        .app
        .post("/api/admin/trickplay/generate", Some(&f.admin), json!({}))
        .await;
    assert_eq!(body["queued"], 2);
    assert_eq!(f.get("/api/admin/trickplay").await["waiting"], 2);
    let (status, _) = f
        .app
        .request(
            Method::DELETE,
            "/api/admin/trickplay/queue",
            Some(&f.admin),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(f.get("/api/admin/trickplay").await["waiting"], 0);

    // A batch of one, then the rest.
    f.app.state.trickplay.clone().spawn();
    let wait_ready = |ready: i64| {
        let f = &f;
        async move {
            for _ in 0..300 {
                let o = f.get("/api/admin/trickplay").await;
                if o["ready"] == ready && o["waiting"] == 0 && o["current"].is_null() {
                    return o;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            panic!("thumbnails not made");
        }
    };
    let (_, body) = f
        .app
        .post(
            "/api/admin/trickplay/generate",
            Some(&f.admin),
            json!({ "count": 1 }),
        )
        .await;
    assert_eq!(body["queued"], 1);
    assert_eq!(wait_ready(1).await["missing"], 1);
    let (_, body) = f
        .app
        .post("/api/admin/trickplay/generate", Some(&f.admin), json!({}))
        .await;
    assert_eq!(body["queued"], 1, "only what's missing");
    assert_eq!(wait_ready(2).await["missing"], 0);

    // Administrators only.
    let (status, _) = f.app.get("/api/admin/trickplay", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn admins_see_where_an_item_comes_from_before_identifying_it() {
    let f = fixture().await;
    touch(
        f.media.path(),
        "Films/Wrong Name (2020)/Wrong.Name.2020.1080p.mkv",
    );
    touch(
        f.media.path(),
        "Shows/Some Show/Season 01/Some Show - S01E01.mkv",
    );
    f.library("movies", "Films").await;
    f.library("series", "Shows").await;
    let movie = f.get("/api/movies").await["items"][0]["id"]
        .as_i64()
        .unwrap();
    let series = f.get("/api/series").await["items"][0]["id"]
        .as_i64()
        .unwrap();
    assert_eq!(
        f.get(&format!("/api/admin/movies/{movie}/source")).await["paths"],
        json!(["Films/Wrong Name (2020)/Wrong.Name.2020.1080p.mkv"])
    );
    assert_eq!(
        f.get(&format!("/api/admin/series/{series}/source")).await["paths"],
        json!(["Shows/Some Show"])
    );
    let (status, _) = f
        .app
        .get(&format!("/api/admin/movies/{movie}/source"), None)
        .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn lists_filter_on_watched_and_flag_the_watchlist() {
    let f = fixture().await;
    touch(f.media.path(), "Films/Seen (2020)/Seen.mkv");
    touch(f.media.path(), "Films/Unseen (2021)/Unseen.mkv");
    touch(f.media.path(), "Shows/Done/Season 01/Done - S01E01.mkv");
    touch(
        f.media.path(),
        "Shows/Started/Season 01/Started - S01E01.mkv",
    );
    touch(
        f.media.path(),
        "Shows/Started/Season 01/Started - S01E02.mkv",
    );
    f.library("movies", "Films").await;
    f.library("series", "Shows").await;
    let id_of = |list: &Value, title: &str| {
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["title"] == title)
            .unwrap()["id"]
            .as_i64()
            .unwrap()
    };
    let movies = f.get("/api/movies").await;
    let (seen, unseen) = (id_of(&movies, "Seen"), id_of(&movies, "Unseen"));
    let series = f.get("/api/series").await;
    let (done, started) = (id_of(&series, "Done"), id_of(&series, "Started"));
    let put = |uri: String, body: Value| {
        let f = &f;
        async move {
            let (status, b) = f
                .app
                .request(Method::PUT, &uri, Some(&f.admin), Some(body))
                .await;
            assert_eq!(status, StatusCode::NO_CONTENT, "{uri}: {b}");
        }
    };
    put(
        format!("/api/played/movie/{seen}"),
        json!({ "played": true }),
    )
    .await;
    put(
        format!("/api/played/series/{done}"),
        json!({ "played": true }),
    )
    .await;
    let e1 = f.episodes(started, 1).await[0]["id"].as_i64().unwrap();
    put(
        format!("/api/played/episode/{e1}"),
        json!({ "played": true }),
    )
    .await;
    put(
        format!("/api/watchlist/{unseen}"),
        json!({ "audio_language": null }),
    )
    .await;
    put(format!("/api/watchlist/series/{started}"), json!({})).await;

    let titles = |page: Value| {
        let titles: Vec<String> = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["title"].as_str().unwrap().to_owned())
            .collect();
        (titles, page["total"].as_i64().unwrap())
    };
    assert_eq!(
        titles(f.get("/api/movies?watched=true").await),
        (vec!["Seen".to_owned()], 1)
    );
    assert_eq!(
        titles(f.get("/api/movies?watched=false").await),
        (vec!["Unseen".to_owned()], 1)
    );
    // Half-watched still counts as not watched.
    assert_eq!(
        titles(f.get("/api/series?watched=true").await),
        (vec!["Done".to_owned()], 1)
    );
    assert_eq!(
        titles(f.get("/api/series?watched=false").await),
        (vec!["Started".to_owned()], 1)
    );

    let movies = f.get("/api/movies").await;
    let flag = |list: &Value, id: i64| {
        list["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["id"] == id)
            .unwrap()["in_watchlist"]
            .clone()
    };
    assert_eq!(flag(&movies, unseen), json!(true));
    assert_eq!(flag(&movies, seen), json!(false));
    let series = f.get("/api/series").await;
    assert_eq!(flag(&series, started), json!(true));
    assert_eq!(flag(&series, done), json!(false));
}

#[tokio::test]
async fn the_original_plays_when_understood_or_preferred() {
    if !ffmpeg_available() {
        return;
    }
    let f = fixture().await;
    // French first and default, as French releases often are; English second.
    let file = f.media.path().join("Films/Heat (1995)/Heat.mkv");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let status = Command::new("ffmpeg")
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=2:size=320x240:rate=25",
        ])
        .args([
            "-f",
            "lavfi",
            "-i",
            "sine=duration=2",
            "-f",
            "lavfi",
            "-i",
            "sine=duration=2",
        ])
        .args([
            "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-c:a", "aac",
        ])
        .args([
            "-metadata:s:a:0",
            "language=fre",
            "-metadata:s:a:1",
            "language=eng",
        ])
        .args(["-disposition:a:0", "default", "-shortest"])
        .arg(&file)
        .status()
        .unwrap();
    assert!(status.success());
    f.library("movies", "Films").await;
    let id = f.get("/api/movies").await["items"][0]["id"]
        .as_i64()
        .unwrap();
    sqlx::query("UPDATE movies SET original_language = 'eng' WHERE id = ?")
        .bind(id)
        .execute(&f.app.state.db)
        .await
        .unwrap();
    let info = f.get(&format!("/api/movies/{id}")).await;
    let audio = info["file"]["media"]["audio"].as_array().unwrap().clone();
    let index_of =
        |lang: &str| audio.iter().find(|a| a["language"] == lang).unwrap()["index"].clone();
    let play = |prefs: Value| {
        let f = &f;
        async move {
            let (status, body) = f
                .app
                .request(
                    Method::PUT,
                    "/api/me/preferences",
                    Some(&f.admin),
                    Some(prefs),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let (status, info) = f
                .app
                .post(
                    "/api/playback",
                    Some(&f.admin),
                    json!({ "kind": "movie", "id": id, "capabilities": browser_caps() }),
                )
                .await;
            assert_eq!(status, StatusCode::OK, "{info}");
            info["audio_index"].clone()
        }
    };
    let prefs = |spoken: &[&str], prefer_dub: bool| json!({ "spoken_languages": spoken, "prefer_dub": prefer_dub, "subtitle_mode": "foreign" });
    assert_eq!(
        play(prefs(&["fre"], false)).await,
        index_of("eng"),
        "original version"
    );
    assert_eq!(play(prefs(&["fre"], true)).await, index_of("fre"), "dubbed");
    assert_eq!(
        play(prefs(&["fre", "eng"], true)).await,
        index_of("eng"),
        "English understood: the original"
    );
    // Unknown original language: the file's default track.
    sqlx::query("UPDATE movies SET original_language = NULL WHERE id = ?")
        .bind(id)
        .execute(&f.app.state.db)
        .await
        .unwrap();
    assert_eq!(play(prefs(&["eng"], false)).await, index_of("fre"));
}

#[tokio::test]
async fn a_track_choice_is_kept_for_that_movie() {
    if !ffmpeg_available() {
        return;
    }
    let f = fixture().await;
    // French (default) and English audio, French and English subtitles next to it.
    let file = f.media.path().join("Films/Heat (1995)/Heat.mkv");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let status = Command::new("ffmpeg")
        .args([
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=2:size=320x240:rate=25",
        ])
        .args([
            "-f",
            "lavfi",
            "-i",
            "sine=duration=2",
            "-f",
            "lavfi",
            "-i",
            "sine=duration=2",
        ])
        .args([
            "-map", "0", "-map", "1", "-map", "2", "-c:v", "libx264", "-c:a", "aac",
        ])
        .args([
            "-metadata:s:a:0",
            "language=fre",
            "-metadata:s:a:1",
            "language=eng",
        ])
        .args(["-disposition:a:0", "default", "-shortest"])
        .arg(&file)
        .status()
        .unwrap();
    assert!(status.success());
    for lang in ["fr", "en"] {
        std::fs::write(
            file.with_file_name(format!("Heat.{lang}.srt")),
            "1\n00:00:00,500 --> 00:00:01,500\nHello\n",
        )
        .unwrap();
    }
    f.library("movies", "Films").await;
    let movies = f.get("/api/movies").await;
    let id = movies["items"][0]["id"].as_i64().unwrap();
    let play = |extra: Value| {
        let f = &f;
        async move {
            let mut body = json!({ "kind": "movie", "id": id, "capabilities": browser_caps() });
            body.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            let (status, info) = f.app.post("/api/playback", Some(&f.admin), body).await;
            assert_eq!(status, StatusCode::OK, "{info}");
            info
        }
    };
    let info = play(json!({})).await;
    let audio = info["audio_tracks"].as_array().unwrap().clone();
    let index_of =
        |lang: &str| audio.iter().find(|a| a["language"] == lang).unwrap()["index"].clone();
    let subtitle_of = |info: &Value, lang: &str| {
        info["subtitles"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["language"] == lang)
            .unwrap()["id"]
            .clone()
    };
    // French, understood: no subtitles.
    assert_eq!(info["audio_index"], index_of("fre"));
    assert_eq!(info["subtitle"], Value::Null);

    // English audio, which they don't understand: French subtitles come with it.
    let info = play(json!({ "audio_index": index_of("eng"), "remember": true })).await;
    assert_eq!(info["audio_index"], index_of("eng"));
    assert_eq!(info["subtitle"], subtitle_of(&info, "fre"));
    // Then English subtitles: the audio stays English.
    let english = subtitle_of(&info, "eng");
    let info = play(json!({ "subtitle": english, "remember": true })).await;
    assert_eq!(
        (&info["audio_index"], &info["subtitle"]),
        (&index_of("eng"), &english)
    );

    // Next time, for this movie: the same tracks.
    let info = play(json!({})).await;
    assert_eq!(
        (&info["audio_index"], &info["subtitle"]),
        (&index_of("eng"), &english)
    );
    // The download of it starts on English too.
    let stored: Option<String> =
        sqlx::query_scalar("SELECT audio_language FROM movie_track_preferences WHERE movie_id = ?")
            .bind(id)
            .fetch_one(&f.app.state.db)
            .await
            .unwrap();
    assert_eq!(stored.as_deref(), Some("eng"));
}

/// A 4 s MKV with French then English subtitles inside (streams 2 and 3).
fn make_video_with_subtitles(root: &Path, relative: &str) {
    let full = root.join(relative);
    std::fs::create_dir_all(full.parent().unwrap()).unwrap();
    let fr = root.join("fr.srt");
    let en = root.join("en.srt");
    std::fs::write(&fr, "1\n00:00:01,000 --> 00:00:02,000\nBonjour\n").unwrap();
    std::fs::write(&en, "1\n00:00:01,000 --> 00:00:02,000\nHello\n").unwrap();
    let status = Command::new("ffmpeg")
        .args(["-v", "error", "-f", "lavfi", "-i"])
        .arg("testsrc2=duration=4:size=320x240:rate=25")
        .args(["-f", "lavfi", "-i", "sine=duration=4", "-i"])
        .arg(&fr)
        .arg("-i")
        .arg(&en)
        .args(["-map", "0", "-map", "1", "-map", "2", "-map", "3"])
        .args(["-c:v", "libx264", "-c:a", "aac", "-c:s", "srt"])
        .args(["-metadata:s:a:0", "language=eng"])
        .args([
            "-metadata:s:s:0",
            "language=fre",
            "-metadata:s:s:1",
            "language=eng",
        ])
        .arg(&full)
        .status()
        .unwrap();
    assert!(status.success());
    std::fs::remove_file(fr).unwrap();
    std::fs::remove_file(en).unwrap();
}

#[tokio::test]
async fn embedded_subtitles_are_converted_in_one_read() {
    use batvision_server::playback::subtitles;
    if !ffmpeg_available() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    make_video_with_subtitles(dir.path(), "clip.mkv");
    let input = dir.path().join("clip.mkv");
    let ffmpeg = Path::new("ffmpeg");
    let one_pass = subtitles::embedded_to_webvtt(ffmpeg, &input, &[2, 3], dir.path()).await;
    let one_pass: Vec<String> = one_pass.into_iter().map(Result::unwrap).collect();
    // The same as converting each one alone.
    for (index, vtt) in [2, 3].into_iter().zip(&one_pass) {
        let alone = subtitles::to_webvtt(ffmpeg, &input, Some(index))
            .await
            .unwrap();
        assert_eq!(&alone, vtt);
    }
    assert!(one_pass[0].contains("Bonjour") && one_pass[1].contains("Hello"));
    // The work folder is cleaned up.
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);

    // A stream ffmpeg can't make WebVTT of (the video) doesn't take the others down.
    let mixed = subtitles::embedded_to_webvtt(ffmpeg, &input, &[0, 3], dir.path()).await;
    assert!(mixed[0].is_err());
    assert_eq!(mixed[1].as_ref().unwrap(), &one_pass[1]);
}

#[tokio::test]
async fn asking_for_one_embedded_subtitle_caches_them_all() {
    if !ffmpeg_available() {
        return;
    }
    let f = fixture().await;
    make_video_with_subtitles(f.media.path(), "Films/Clip (2020)/Clip.mkv");
    f.library("movies", "Films").await;
    let id = f.get("/api/movies").await["items"][0]["id"]
        .as_i64()
        .unwrap();
    let (status, info) = f
        .app
        .post(
            "/api/playback",
            Some(&f.admin),
            json!({ "kind": "movie", "id": id, "capabilities": browser_caps() }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{info}");
    // French subtitles chosen automatically: the admin's language is fr-FR, the audio English.
    let (status, vtt) = f
        .app
        .get(info["subtitle_url"].as_str().unwrap(), None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(vtt.as_str().unwrap().contains("Bonjour"), "{vtt}");
    let mut cached: Vec<String> = std::fs::read_dir(f._cache.path().join("subtitles"))
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    cached.sort();
    let file_id = info["media_file_id"].as_i64().unwrap();
    assert_eq!(cached.len(), 2, "{cached:?}");
    assert!(
        cached[0].starts_with(&format!("{file_id}_2_")),
        "{cached:?}"
    );
    assert!(
        cached[1].starts_with(&format!("{file_id}_3_")),
        "{cached:?}"
    );
    assert!(
        std::fs::read_to_string(f._cache.path().join("subtitles").join(&cached[1]))
            .unwrap()
            .contains("Hello")
    );
}
