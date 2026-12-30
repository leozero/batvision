//! Comics read aloud (D134), with a narrator that answers in advance.

mod common;

use std::{io::Write, path::Path, time::Duration};

use axum::{
    body::Body,
    http::{HeaderMap, Method, Request, StatusCode},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use batvision_server::library::scanner;
use common::{TestApp, test_config};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use wiremock::{
    Mock, MockServer, Respond, ResponseTemplate,
    matchers::{method, path},
};
use zip::{ZipWriter, write::SimpleFileOptions};

const PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/// On each page, two lines of three bytes: "a0a" then "b0b" for the first of a request.
struct Reads;

impl Respond for Reads {
    fn respond(&self, request: &wiremock::Request) -> ResponseTemplate {
        let body: Value = request.body_json().unwrap();
        let pages: Vec<Value> = (0..body["pages"].as_array().unwrap().len())
            .map(|n| {
                let line = |who: &str, panel: usize| {
                    json!({"panel": panel, "box": [0.1, 0.1, 0.2, 0.1], "text": who,
                           "mp3": STANDARD.encode(format!("{who}{n}{who}"))})
                };
                json!({"panels": [[0.5, 0.0, 0.5, 1.0], [0.0, 0.0, 0.5, 1.0]],
                       "lines": [line("a", 0), line("b", 1)]})
            })
            .collect();
        ResponseTemplate::new(200).set_body_json(json!({ "pages": pages }))
    }
}

struct Fixture {
    app: TestApp,
    admin: String,
    narrator: MockServer,
    library: i64,
    media: tempfile::TempDir,
    data: tempfile::TempDir,
    _cache: tempfile::TempDir,
}

fn comic(root: &Path, name: &str, pages: usize) {
    let path = root.join("Books").join(name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut zip = ZipWriter::new(std::fs::File::create(path).unwrap());
    for n in 0..pages {
        zip.start_file(format!("{n:03}.png"), SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&STANDARD.decode(PIXEL).unwrap()).unwrap();
    }
    zip.finish().unwrap();
}

impl Fixture {
    async fn new(fill: impl FnOnce(&Path)) -> Self {
        let narrator = MockServer::start().await;
        let (media, data, cache) = (
            tempfile::tempdir().unwrap(),
            tempfile::tempdir().unwrap(),
            tempfile::tempdir().unwrap(),
        );
        fill(media.path());
        let mut config = test_config();
        config.media_dir = media.path().into();
        config.data_dir = data.path().into();
        config.cache_dir = cache.path().into();
        config.narrator_url = Some(narrator.uri());
        let app = TestApp::with_config(config).await;
        let (admin, _) = app.ready_admin().await;
        let library = sqlx::query_scalar(
            "INSERT INTO libraries (name, kind, path, created_at)
             VALUES ('Books', 'books', 'Books', 1) RETURNING id",
        )
        .fetch_one(&app.state.db)
        .await
        .unwrap();
        let fixture = Self {
            app,
            admin,
            narrator,
            library,
            media,
            data,
            _cache: cache,
        };
        fixture.scan().await;
        fixture
    }

    async fn scan(&self) {
        scanner::run_scan(&self.app.state, self.library)
            .await
            .unwrap();
    }

    async fn reads(&self) {
        Mock::given(method("POST"))
            .and(path("/pages"))
            .respond_with(Reads)
            .mount(&self.narrator)
            .await;
    }

    async fn asked(&self) -> Vec<Value> {
        self.narrator
            .received_requests()
            .await
            .unwrap()
            .iter()
            .filter(|r| r.url.path() == "/pages")
            .map(|r| r.body_json().unwrap())
            .collect()
    }

    fn start(&self) {
        self.app.state.narration.clone().spawn();
    }

    async fn call(&self, method: Method, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
        self.app.request(method, uri, Some(&self.admin), body).await
    }

    async fn ok(&self, uri: &str) -> Value {
        let (status, body) = self.call(Method::GET, uri, None).await;
        assert_eq!(status, StatusCode::OK, "{uri}: {body}");
        body
    }

    async fn generate(&self, body: Value) -> i64 {
        let (status, body) = self
            .call(Method::POST, "/api/admin/narration/generate", Some(body))
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["queued"].as_i64().unwrap()
    }

    /// Waits for the overview to look a certain way.
    async fn until(&self, what: &str, done: impl Fn(&Value) -> bool) -> Value {
        for _ in 0..200 {
            let overview = self.ok("/api/admin/narration").await;
            if done(&overview) {
                return overview;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("never {what}: {}", self.ok("/api/admin/narration").await);
    }

    async fn id(&self, title: &str) -> i64 {
        sqlx::query_scalar("SELECT id FROM books WHERE path LIKE ?")
            .bind(format!("%{title}%"))
            .fetch_one(&self.app.state.db)
            .await
            .unwrap()
    }

    async fn queue_order(&self) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT b.path FROM narrations n JOIN books b ON b.id = n.book_id
             WHERE n.state = 'waiting' ORDER BY n.position",
        )
        .fetch_all(&self.app.state.db)
        .await
        .unwrap()
    }

    async fn raw(&self, uri: &str, range: Option<&str>) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut request = Request::get(uri);
        if let Some(range) = range {
            request = request.header("range", range);
        }
        let request = request.body(Body::empty()).unwrap();
        let response = self.app.router.clone().oneshot(request).await.unwrap();
        let (parts, body) = response.into_parts();
        let bytes = body.collect().await.unwrap().to_bytes().to_vec();
        (parts.status, parts.headers, bytes)
    }
}

#[tokio::test]
async fn a_comic_becomes_one_mp3_with_its_panels() {
    let f = Fixture::new(|root| comic(root, "Akira.cbz", 6)).await;
    f.reads().await;
    let id = f.id("Akira").await;
    assert_eq!(
        f.ok(&format!("/api/books/{id}/open")).await["narrated_pages"],
        0
    );
    let narration = format!("/api/books/{id}/narration");
    assert_eq!(f.call(Method::GET, &narration, None).await.0, 404);

    f.start();
    assert_eq!(f.generate(json!({"count": 5})).await, 1);
    let overview = f.until("ready", |o| o["ready"] == 1).await;
    assert_eq!(overview["waiting"], 0);
    // Four pages, then the two left, in the server's language when the file doesn't say.
    let asked = f.asked().await;
    let sizes: Vec<_> = asked
        .iter()
        .map(|r| r["pages"].as_array().unwrap().len())
        .collect();
    assert_eq!(sizes, [4, 2]);
    assert_eq!(asked[0]["language"], "fr");
    assert_eq!(asked[0]["pages"][0], PIXEL);

    assert_eq!(
        f.ok(&format!("/api/books/{id}/open")).await["narrated_pages"],
        6
    );
    let content = f.ok(&narration).await;
    assert_eq!(content["pages"].as_array().unwrap().len(), 6);
    let line = &content["pages"][4]["lines"][1];
    assert_eq!(
        *line,
        json!({"panel": 1, "area": [0.1, 0.1, 0.2, 0.1], "text": "b", "start": 27, "end": 30})
    );
    let url = content["audio_url"].as_str().unwrap();
    let (status, headers, bytes) = f.raw(&format!("{url}/27-30.mp3"), None).await;
    assert_eq!((status, bytes.as_slice()), (StatusCode::OK, &b"b0b"[..]));
    assert_eq!(headers["content-type"], "audio/mpeg");
    let (status, headers, bytes) = f.raw(&format!("{url}/27-30.mp3"), Some("bytes=0-1")).await;
    assert_eq!(
        (status, bytes.as_slice()),
        (StatusCode::PARTIAL_CONTENT, &b"b0"[..])
    );
    assert_eq!(headers["content-range"], "bytes 0-1/3");
    for wrong in ["30-27", "0-37", "36-39", "-1-3", "x", "27-30.wav"] {
        let (status, ..) = f.raw(&format!("{url}/{wrong}.mp3"), None).await;
        assert_eq!(status, 404, "{wrong}");
    }

    let mp3 = content["mp3_url"].as_str().unwrap();
    let (_, headers, bytes) = f.raw(&format!("{mp3}?download=true"), None).await;
    assert_eq!(bytes, b"a0ab0ba1ab1ba2ab2ba3ab3ba0ab0ba1ab1b");
    assert_eq!(headers["content-type"], "audio/mpeg");
    assert_eq!(
        headers["content-disposition"],
        "attachment; filename*=UTF-8''Akira%2Emp3"
    );
    let (status, ..) = f.raw("/api/books/narration/forged/book.mp3", None).await;
    assert_eq!(status, 404);
}

#[tokio::test]
async fn batches_start_with_what_is_being_read() {
    let f = Fixture::new(|root| {
        for n in [1, 2, 10] {
            comic(root, &format!("Akira/Akira T{n:02}.cbz"), 1);
            comic(root, &format!("Berserk/Berserk T{n:02}.cbz"), 1);
        }
    })
    .await;
    let (first, second) = (f.id("Berserk T01").await, f.id("Berserk T02").await);
    f.call(
        Method::PUT,
        &format!("/api/books/{first}/read"),
        Some(json!({"read": true})),
    )
    .await;
    // Nothing runs: the queue only fills.
    assert_eq!(f.generate(json!({"count": 2})).await, 2);
    let names = |paths: Vec<String>| -> Vec<String> {
        paths
            .iter()
            .map(|p| p.rsplit('/').next().unwrap().replace(".cbz", ""))
            .collect()
    };
    assert_eq!(names(f.queue_order().await), ["Berserk T02", "Berserk T10"]);
    // One series only, then the rest: nothing twice.
    let overview = f.ok("/api/admin/narration").await;
    let akira = &overview["series"][0];
    assert_eq!(
        (&akira["title"], &akira["books"]),
        (&json!("Akira"), &json!(3))
    );
    assert_eq!(
        f.generate(json!({"count": 1, "series_id": akira["id"]}))
            .await,
        1
    );
    assert_eq!(f.generate(json!({})).await, 3);
    assert_eq!(
        names(f.queue_order().await),
        [
            "Berserk T02",
            "Berserk T10",
            "Akira T01",
            "Berserk T01",
            "Akira T02",
            "Akira T10"
        ]
    );
    assert_eq!(f.generate(json!({})).await, 0);
    assert_eq!(f.ok("/api/admin/narration").await["waiting"], 6);

    let (status, _) = f
        .call(Method::DELETE, "/api/admin/narration/queue", None)
        .await;
    assert_eq!(status, 204);
    assert_eq!(f.ok("/api/admin/narration").await["waiting"], 0);

    // Read right to left, as the reader chose.
    f.call(
        Method::PUT,
        &format!("/api/books/{second}/direction"),
        Some(json!({"right_to_left": true})),
    )
    .await;
    f.reads().await;
    f.start();
    f.generate(json!({"count": 1})).await;
    f.until("ready", |o| o["ready"] == 1).await;
    assert_eq!(f.asked().await[0]["right_to_left"], true);
}

#[tokio::test]
async fn a_busy_narrator_is_waited_for() {
    let f = Fixture::new(|root| comic(root, "Akira T03.cbz", 1)).await;
    Mock::given(method("GET"))
        .and(path("/health"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"problem": "gpu_busy"})))
        .mount(&f.narrator)
        .await;
    Mock::given(method("POST"))
        .and(path("/pages"))
        .respond_with(ResponseTemplate::new(503).set_body_json(json!({"problem": "gpu_busy"})))
        .up_to_n_times(1)
        .mount(&f.narrator)
        .await;
    f.reads().await;
    f.start();
    f.generate(json!({})).await;
    let waiting = f.until("asked", |o| !o["current"].is_null()).await;
    assert_eq!(waiting["problem"], "gpu_busy");
    assert_eq!(waiting["current"]["number"], 3.0);
    while f.asked().await.is_empty() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(f.ok("/api/admin/narration").await["failed"], 0);
    // Asking again tries again at once.
    assert_eq!(f.generate(json!({})).await, 0);
    f.until("ready", |o| o["ready"] == 1).await;
}

#[tokio::test]
async fn a_failing_comic_leaves_its_place_to_the_next() {
    let f = Fixture::new(|root| {
        comic(root, "Akira.cbz", 1);
        comic(root, "Blame.cbz", 2);
    })
    .await;
    Mock::given(method("POST"))
        .and(path("/pages"))
        .respond_with(ResponseTemplate::new(500).set_body_json(json!({"error": "boom"})))
        .up_to_n_times(3)
        .mount(&f.narrator)
        .await;
    f.reads().await;
    f.start();
    f.generate(json!({})).await;
    let overview = f
        .until("over", |o| o["ready"] == 1 && o["failed"] == 1)
        .await;
    assert_eq!(overview["waiting"], 0);
    let error: String = sqlx::query_scalar("SELECT error FROM narrations WHERE state = 'failed'")
        .fetch_one(&f.app.state.db)
        .await
        .unwrap();
    assert!(error.contains("boom"), "{error}");
    // Asked again, it gets another chance.
    assert_eq!(f.generate(json!({})).await, 1);
    f.until("ready", |o| o["ready"] == 2).await;
}

#[tokio::test]
async fn a_stopped_comic_goes_on_where_it_was_and_a_new_file_starts_over() {
    let f = Fixture::new(|root| comic(root, "Akira.cbz", 6)).await;
    let slow = Mock::given(method("POST"))
        .and(path("/pages"))
        .respond_with(|request: &wiremock::Request| {
            Reads.respond(request).set_delay(Duration::from_millis(400))
        })
        .mount_as_scoped(&f.narrator)
        .await;
    let id = f.id("Akira").await;
    f.start();
    f.generate(json!({})).await;
    f.until("half done", |o| o["current"]["pages_done"] == 4)
        .await;
    // What is done can already be read.
    let done = f.ok(&format!("/api/books/{id}/narration")).await;
    assert_eq!(done["pages"].as_array().unwrap().len(), 4);
    assert!(done["mp3_url"].is_null());
    f.call(Method::DELETE, "/api/admin/narration/queue", None)
        .await;
    drop(slow);
    f.until("stopped", |o| o["current"].is_null()).await;

    // The last pages were being made: they are kept. Put back to half, with a crash's rest.
    let mp3 = f.data.path().join(format!("narration/{id}.mp3"));
    let mut bytes = std::fs::read(&mp3).unwrap();
    bytes.truncate(24);
    bytes.extend(b"rest of a crash");
    std::fs::write(&mp3, bytes).unwrap();
    sqlx::raw_sql(
        "UPDATE narrations SET state = 'paused', pages_done = 4, audio_bytes = 24;
         DELETE FROM narration_pages WHERE page >= 4",
    )
    .execute(&f.app.state.db)
    .await
    .unwrap();
    f.narrator.reset().await;
    f.reads().await;
    assert_eq!(f.generate(json!({"count": 1})).await, 1);
    f.until("ready", |o| o["ready"] == 1).await;
    assert_eq!(f.asked().await.len(), 1, "only the pages left");
    assert_eq!(
        std::fs::read(&mp3).unwrap(),
        b"a0ab0ba1ab1ba2ab2ba3ab3ba0ab0ba1ab1b"
    );

    // Another file under the same name: nothing of the old one is served.
    comic(f.media.path(), "Akira.cbz", 1);
    let file = std::fs::File::options()
        .write(true)
        .open(f.media.path().join("Books/Akira.cbz"))
        .unwrap();
    file.set_modified(std::time::SystemTime::now() + Duration::from_secs(60))
        .unwrap();
    f.scan().await;
    assert_eq!(f.ok("/api/admin/narration").await["ready"], 0);
    assert_eq!(
        f.ok(&format!("/api/books/{id}/open")).await["narrated_pages"],
        0
    );
    assert_eq!(f.generate(json!({})).await, 1);
    f.until("ready", |o| o["ready"] == 1).await;
    assert_eq!(std::fs::read(&mp3).unwrap(), b"a0ab0b");
    let content = f.ok(&format!("/api/books/{id}/narration")).await;
    assert_eq!(content["pages"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn only_administrators_and_only_with_a_narrator() {
    let app = TestApp::new().await;
    let (admin, _) = app.ready_admin().await;
    let overview = app.get("/api/admin/narration", Some(&admin)).await.1;
    assert_eq!(overview["available"], false);
    assert!(overview["problem"].is_null());
    let (status, body) = app
        .post("/api/admin/narration/generate", Some(&admin), json!({}))
        .await;
    assert_eq!(
        (status, &body["code"]),
        (StatusCode::CONFLICT, &json!("no_narrator"))
    );
    assert_eq!(app.get("/api/admin/narration", None).await.0, 401);
}
