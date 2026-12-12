//! Timings of the hot paths on a large library (D123). Not run by default:
//! `cargo test --release --test perf -- --ignored --nocapture`. Needs ffmpeg.
mod common;

use std::{
    process::Command,
    time::{Duration, Instant},
};

use axum::http::StatusCode;
use common::{TestApp, test_config};
use serde_json::json;

const MOVIES: i64 = 500;
const SERIES: i64 = 20;
const EPISODES_PER_SERIES: i64 = 30;

/// The ffprobe JSON of a file shaped like a typical remux: one video, three audio and six
/// text subtitle tracks, all tagged.
fn sample_probe(dir: &std::path::Path) -> String {
    let file = dir.join("sample.mkv");
    let srt = dir.join("sample.srt");
    std::fs::write(&srt, "1\n00:00:00,000 --> 00:00:01,000\nHello\n").unwrap();
    let mut cmd = Command::new("ffmpeg");
    cmd.args(["-v", "error", "-f", "lavfi", "-i"])
        .arg("testsrc2=duration=1:size=320x180:rate=25");
    for _ in 0..3 {
        cmd.args(["-f", "lavfi", "-i", "sine=duration=1"]);
    }
    for _ in 0..6 {
        cmd.arg("-i").arg(&srt);
    }
    for i in 0..10 {
        cmd.args(["-map", &format!("{i}")]);
    }
    let langs = ["fre", "eng", "ger", "spa", "ita", "jpn"];
    for (i, lang) in langs.iter().take(3).enumerate() {
        cmd.args([&format!("-metadata:s:a:{i}"), &format!("language={lang}")]);
        cmd.args([&format!("-metadata:s:a:{i}"), &format!("title={lang} 5.1")]);
    }
    for (i, lang) in langs.iter().enumerate() {
        cmd.args([&format!("-metadata:s:s:{i}"), &format!("language={lang}")]);
    }
    let status = cmd
        .args(["-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac"])
        .args(["-c:s", "srt", "-shortest", "-y"])
        .arg(&file)
        .status()
        .unwrap();
    assert!(status.success());
    let out = Command::new("ffprobe")
        .args(["-v", "error", "-print_format", "json"])
        .args(["-show_format", "-show_streams"])
        .arg(&file)
        .output()
        .unwrap();
    String::from_utf8(out.stdout).unwrap()
}

async fn time(app: &TestApp, token: &str, label: &str, uri: &str, post: bool, runs: u32) {
    let mut total = Duration::ZERO;
    for _ in 0..runs {
        let start = Instant::now();
        let (status, body) = if post {
            app.post(uri, Some(token), json!({})).await
        } else {
            app.get(uri, Some(token)).await
        };
        total += start.elapsed();
        assert_eq!(status, StatusCode::OK, "{body}");
    }
    println!(
        "{label:<28} {:>8.2} ms",
        total.as_secs_f64() * 1000.0 / runs as f64
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "benchmark"]
async fn hot_paths() {
    let dir = tempfile::tempdir().unwrap();
    let probe = sample_probe(dir.path());
    println!("probe JSON: {} bytes", probe.len());
    let mut config = test_config();
    config.media_dir = dir.path().to_path_buf();
    config.cache_dir = dir.path().join("cache");
    // On disk, WAL and a pool of connections, as in production.
    let db = batvision_server::db::open(dir.path()).await.unwrap();
    let state = batvision_server::AppState::new(config, db);
    let app = TestApp {
        router: batvision_server::app(state.clone()),
        state,
    };
    let (admin, _) = app.ready_admin().await;
    let phone = app.create_user(&admin, "alice").await;
    let (_, devices) = app.get("/api/me/devices", Some(&phone)).await;
    let phone_id = devices[0]["id"].as_i64().unwrap();
    let (_, me) = app.get("/api/me", Some(&phone)).await;
    let user_id = me["id"].as_i64().unwrap();

    let db = &app.state.db;
    let mut tx = db.begin().await.unwrap();
    for (id, kind) in [(1, "movies"), (2, "series")] {
        sqlx::query(
            "INSERT INTO libraries (id, name, kind, path, created_at) VALUES (?, ?, ?, ?, 0)",
        )
        .bind(id)
        .bind(kind)
        .bind(kind)
        .bind(kind)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    let mut file = 0;
    let mut add_file = async |tx: &mut sqlx::SqliteConnection, kind: &str, item: i64, size: i64| {
        file += 1;
        sqlx::query(
            "INSERT INTO media_files (path, item_kind, item_id, size_bytes, modified_at,
               duration_ms, probe_json) VALUES (?, ?, ?, ?, 0, 1000, ?)",
        )
        .bind(format!("f{file}.mkv"))
        .bind(kind)
        .bind(item)
        .bind(size)
        .bind(&probe)
        .execute(tx)
        .await
        .unwrap();
    };
    for m in 1..=MOVIES {
        sqlx::query(
            "INSERT INTO movies (id, library_id, source_path, parsed_title, added_at,
               backdrop_path) VALUES (?, 1, ?, ?, ?, '/b.jpg')",
        )
        .bind(m)
        .bind(format!("m{m}"))
        .bind(format!("Movie {m}"))
        .bind(m)
        .execute(&mut *tx)
        .await
        .unwrap();
        // Two versions each (D102).
        add_file(&mut tx, "movie", m, 2_000).await;
        add_file(&mut tx, "movie", m, 1_000).await;
    }
    let mut episode = 0;
    for s in 1..=SERIES {
        sqlx::query(
            "INSERT INTO series (id, library_id, source_path, parsed_title, added_at)
             VALUES (?, 2, ?, ?, 0)",
        )
        .bind(s)
        .bind(format!("s{s}"))
        .bind(format!("Series {s}"))
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query("INSERT INTO seasons (id, series_id, season_number) VALUES (?, ?, 1)")
            .bind(s)
            .bind(s)
            .execute(&mut *tx)
            .await
            .unwrap();
        for e in 1..=EPISODES_PER_SERIES {
            episode += 1;
            sqlx::query(
                "INSERT INTO episodes (id, series_id, season_id, season_number, episode_number,
                   added_at) VALUES (?, ?, ?, 1, ?, 0)",
            )
            .bind(episode)
            .bind(s)
            .bind(s)
            .bind(e)
            .execute(&mut *tx)
            .await
            .unwrap();
            add_file(&mut tx, "episode", episode, 1_000).await;
            // The first episode of each series is watched (Next up), the second one of
            // a few is in progress (Continue watching).
            if e == 1 || (e == 2 && s <= 5) {
                sqlx::query(
                    "INSERT INTO user_item_data (user_id, item_kind, item_id, position_ms,
                       played, last_played_at, updated_at) VALUES (?, 'episode', ?, ?, ?, ?, 0)",
                )
                .bind(user_id)
                .bind(episode)
                .bind(if e == 1 { 0 } else { 500 })
                .bind(e == 1)
                .bind(s * 10 + e)
                .execute(&mut *tx)
                .await
                .unwrap();
            }
        }
    }
    for m in 1..=20 {
        sqlx::query(
            "INSERT INTO user_item_data (user_id, item_kind, item_id, position_ms, last_played_at,
               updated_at) VALUES (?, 'movie', ?, 500, ?, 0)",
        )
        .bind(user_id)
        .bind(m)
        .bind(100 + m)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    // 40 watchlist movies and 5 watchlist series download on the phone.
    for m in 100..140 {
        sqlx::query("INSERT INTO watchlist (user_id, movie_id, added_at) VALUES (?, ?, 0)")
            .bind(user_id)
            .bind(m)
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    for s in 1..=5 {
        sqlx::query("INSERT INTO watchlist_series (user_id, series_id, added_at) VALUES (?, ?, 0)")
            .bind(user_id)
            .bind(s)
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    tx.commit().await.unwrap();
    let (status, body) = app
        .request(
            axum::http::Method::PUT,
            &format!("/api/downloads/devices/{phone_id}/settings"),
            Some(&phone),
            Some(
                json!({ "auto_download": true, "profile": "mobile", "quota_bytes": null,
                "mobile_data": "off", "mobile_cap_bytes": null, "storage": "internal",
                "charging_only": false }),
            ),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    batvision_server::library::scanner::backfill_probe_facts(db)
        .await
        .unwrap();

    let (_, plan) = app
        .post("/api/downloads/plan", Some(&phone), json!({}))
        .await;
    println!("plan items: {}", plan["items"].as_array().unwrap().len());
    let (_, home) = app.get("/api/home", Some(&phone)).await;
    println!(
        "home: {} continue, {} next up",
        home["continue_watching"].as_array().unwrap().len(),
        home["next_up"].as_array().unwrap().len()
    );

    time(&app, &phone, "GET /api/home", "/api/home", false, 30).await;
    time(
        &app,
        &phone,
        "POST /api/downloads/plan",
        "/api/downloads/plan",
        true,
        30,
    )
    .await;
    time(
        &app,
        &phone,
        "GET /api/movies?limit=200",
        "/api/movies?limit=200",
        false,
        30,
    )
    .await;
    time(
        &app,
        &phone,
        "GET /api/movies/1",
        "/api/movies/1",
        false,
        200,
    )
    .await;
    time(
        &app,
        &phone,
        "GET /api/episodes/1",
        "/api/episodes/1",
        false,
        200,
    )
    .await;
}
