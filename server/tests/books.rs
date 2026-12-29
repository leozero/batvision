//! Book libraries (D130): scan, browsing, reading, progress.

mod common;

use std::{io::Write, path::Path};

use axum::{
    body::Body,
    http::{HeaderMap, Method, Request, StatusCode},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use batvision_server::library::scanner::{self, ScanReport};
use common::{TestApp, test_config};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use zip::{ZipWriter, write::SimpleFileOptions};

/// A whole 1 × 1 image.
const PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/// The start of a PNG: enough to tell its size.
fn png(width: u32, height: u32) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    bytes.extend(width.to_be_bytes());
    bytes.extend(height.to_be_bytes());
    bytes.extend([8, 2, 0, 0, 0, 0, 0, 0, 0]);
    bytes
}

fn archive(root: &Path, relative: &str, entries: &[(&str, &[u8])]) {
    let path = root.join(relative);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut zip = ZipWriter::new(std::fs::File::create(path).unwrap());
    for (name, bytes) in entries {
        zip.start_file(*name, SimpleFileOptions::default()).unwrap();
        zip.write_all(bytes).unwrap();
    }
    zip.finish().unwrap();
}

fn comic(root: &Path, relative: &str) {
    let pixel = STANDARD.decode(PIXEL).unwrap();
    archive(
        root,
        relative,
        &[
            ("v/p10.png", &png(100, 150)),
            ("v/p2.png", &png(200, 150)),
            ("v/p1.png", &pixel),
            ("__MACOSX/v/._p1.png", b"junk"),
            ("v/credits.txt", b"hello"),
        ],
    );
}

const CONTAINER: &str = r#"<?xml version="1.0"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>
<rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#;

const OPF: &str = r##"<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/">
<metadata><dc:title>Dune</dc:title><dc:creator>Frank Herbert</dc:creator>
<dc:description>&lt;p&gt;Une planète de &lt;b&gt;sable&lt;/b&gt;.&lt;/p&gt;</dc:description>
<dc:language>fr</dc:language><dc:date>1965-08-01</dc:date><meta name="cover" content="img"/></metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="c1" href="text/ch%201.xhtml" media-type="application/xhtml+xml"/>
<item id="c2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
<item id="img" href="cover.png" media-type="image/png"/>
</manifest>
<spine><itemref idref="c1"/><itemref idref="c2"/><itemref idref="ghost"/></spine></package>"##;

const NAV: &str = r##"<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body><nav epub:type="toc"><ol><li><a href="text/ch%201.xhtml">Livre&nbsp;I</a>
<ol><li><a href="text/ch2.xhtml#s2">Suite</a></li></ol></li><li><a href="gone.xhtml">Perdu</a></li></ol></nav></body></html>"##;

fn dune(root: &Path, relative: &str, extra: &[(&str, &[u8])]) {
    let pixel = STANDARD.decode(PIXEL).unwrap();
    let mut entries: Vec<(&str, &[u8])> = vec![
        ("mimetype", b"application/epub+zip"),
        ("META-INF/container.xml", CONTAINER.as_bytes()),
        ("OEBPS/content.opf", OPF.as_bytes()),
        ("OEBPS/nav.xhtml", NAV.as_bytes()),
        ("OEBPS/text/ch 1.xhtml", b"<html><body>one</body></html>"),
        ("OEBPS/text/ch2.xhtml", b"<html><body>two</body></html>"),
        ("OEBPS/evil.js", b"alert(1)"),
        ("OEBPS/cover.png", &pixel),
    ];
    entries.extend(extra);
    archive(root, relative, &entries);
}

struct Fixture {
    app: TestApp,
    admin: String,
    library: i64,
    media: tempfile::TempDir,
    _dirs: [tempfile::TempDir; 2],
}

impl Fixture {
    /// A `Books` library, filled by `fill` and scanned once.
    async fn new(fill: impl FnOnce(&Path)) -> Self {
        let media = tempfile::tempdir().unwrap();
        let dirs = [tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap()];
        std::fs::create_dir(media.path().join("Books")).unwrap();
        fill(&media.path().join("Books"));
        let mut config = test_config();
        config.media_dir = media.path().to_path_buf();
        config.data_dir = dirs[0].path().to_path_buf();
        config.cache_dir = dirs[1].path().to_path_buf();
        let app = TestApp::with_config(config).await;
        let (admin, _) = app.ready_admin().await;
        // Added by hand: the route starts a scan of its own.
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
            library,
            media,
            _dirs: dirs,
        };
        fixture.scan().await;
        fixture
    }

    async fn scan(&self) -> ScanReport {
        scanner::run_scan(&self.app.state, self.library)
            .await
            .unwrap()
    }

    fn books(&self) -> std::path::PathBuf {
        self.media.path().join("Books")
    }

    async fn ok(&self, uri: &str) -> Value {
        let (status, body) = self.app.get(uri, Some(&self.admin)).await;
        assert_eq!(status, StatusCode::OK, "{uri}: {body}");
        body
    }

    async fn put(&self, uri: &str, body: Value) -> (StatusCode, Value) {
        self.app
            .request(Method::PUT, uri, Some(&self.admin), Some(body))
            .await
    }

    async fn raw(&self, uri: &str) -> (StatusCode, HeaderMap, Vec<u8>) {
        let request = Request::get(uri).body(Body::empty()).unwrap();
        let response = self.app.router.clone().oneshot(request).await.unwrap();
        let (parts, body) = response.into_parts();
        let bytes = body.collect().await.unwrap().to_bytes().to_vec();
        (parts.status, parts.headers, bytes)
    }
}

fn manga(root: &Path) {
    for n in [1, 2, 10] {
        comic(
            root,
            &format!("Berserk (Miura)/Berserk T{n:02} [Manga FR].cbz"),
        );
    }
}

#[tokio::test]
async fn a_scan_shelves_series_and_lone_books() {
    let f = Fixture::new(|root| {
        manga(root);
        dune(root, "Frank Herbert/Dune (1)/Dune.epub", &[]);
        std::fs::write(root.join("broken.cbz"), b"not a zip").unwrap();
        std::fs::write(root.join("notes.txt"), b"text").unwrap();
    })
    .await;
    let shelf = f.ok("/api/books").await;
    assert_eq!(shelf["total"], 3);
    let titles: Vec<_> = shelf["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| (i["kind"].as_str().unwrap(), i["title"].as_str().unwrap()))
        .collect();
    assert_eq!(
        titles,
        [("series", "Berserk"), ("book", "broken"), ("book", "Dune")]
    );
    assert_eq!(shelf["items"][0]["book_count"], 3);
    assert_eq!(shelf["items"][0]["unread_count"], 3);

    let id = &shelf["items"][0]["id"];
    let series = f.ok(&format!("/api/books/series/{id}")).await;
    let numbers: Vec<_> = series["books"]
        .as_array()
        .unwrap()
        .iter()
        .map(|b| b["number"].as_f64().unwrap())
        .collect();
    assert_eq!(numbers, [1.0, 2.0, 10.0]);
    assert_eq!(series["books"][0]["page_count"], 3);

    let dune = f
        .ok(&format!("/api/books/{}", shelf["items"][2]["id"]))
        .await;
    assert_eq!(dune["author"], "Frank Herbert");
    assert_eq!(dune["summary"], "Une planète de sable .");
    assert_eq!(dune["year"], 1965);

    let broken = shelf["items"][1]["id"].as_i64().unwrap();
    assert_eq!(
        f.ok(&format!("/api/books/{broken}")).await["problem"],
        "unreadable"
    );
    let (status, body) = f
        .app
        .get(&format!("/api/books/{broken}/open"), Some(&f.admin))
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "unreadable_file");
}

#[tokio::test]
async fn a_comic_opens_with_its_pages_in_order() {
    let f = Fixture::new(manga).await;
    let open = f.ok("/api/books/1/open").await;
    let pages: Vec<_> = open["pages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| (p["width"].as_i64().unwrap(), p["height"].as_i64().unwrap()))
        .collect();
    assert_eq!(pages, [(1, 1), (200, 150), (100, 150)], "p1, p2, p10");
    assert_eq!(open["right_to_left"], true, "its name says manga");
    assert_eq!(open["previous_id"], Value::Null);
    assert!(open["next_id"].is_i64());

    let url = open["pages_url"].as_str().unwrap();
    let (status, headers, bytes) = f.raw(&format!("{url}/1")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["content-type"], "image/png");
    assert_eq!(bytes, png(200, 150));
    assert_eq!(f.raw(&format!("{url}/3")).await.0, StatusCode::NOT_FOUND);
    assert_eq!(
        f.raw("/api/books/pages/forged.token/0").await.0,
        StatusCode::NOT_FOUND
    );
    // A comic's token doesn't open the archive's other files.
    let files = url.replace("/pages/", "/files/");
    assert_eq!(
        f.raw(&format!("{files}/v/credits.txt")).await.0,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn an_ebook_opens_with_its_documents_and_contents() {
    let f = Fixture::new(|root| dune(root, "Dune.epub", &[])).await;
    let open = f.ok("/api/books/1/open").await;
    let documents = open["epub"]["documents"].as_array().unwrap();
    assert_eq!(documents.len(), 2, "the missing one is skipped");
    assert_eq!(open["epub"]["sizes"], json!([29, 29]));
    let first = documents[0].as_str().unwrap();
    assert!(first.ends_with("/OEBPS/text/ch%201.xhtml"), "{first}");
    assert_eq!(
        open["epub"]["toc"],
        json!([
            { "title": "Livre I", "section": 0, "fragment": null, "depth": 0 },
            { "title": "Suite", "section": 1, "fragment": "s2", "depth": 1 }
        ])
    );
    let (status, headers, bytes) = f.raw(first).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["content-type"], "application/xhtml+xml");
    let policy = headers["content-security-policy"].to_str().unwrap();
    assert!(
        policy.contains("sandbox"),
        "opened directly, it runs nothing"
    );
    assert!(String::from_utf8(bytes).unwrap().contains("one"));
    let script = first.replace("text/ch%201.xhtml", "evil.js");
    let (_, headers, _) = f.raw(&script).await;
    assert_eq!(headers["content-type"], "application/octet-stream");
}

#[tokio::test]
async fn protected_books_say_so() {
    let encryption = r#"<encryption xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData>
        <enc:CipherData><enc:CipherReference URI="OEBPS/text/ch2.xhtml"/></enc:CipherData>
        </enc:EncryptedData></encryption>"#;
    let f = Fixture::new(|root| {
        dune(
            root,
            "Dune.epub",
            &[("META-INF/encryption.xml", encryption.as_bytes())],
        )
    })
    .await;
    assert_eq!(f.ok("/api/books/1").await["problem"], "protected");
    let (status, body) = f.app.get("/api/books/1/open", Some(&f.admin)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "protected_book");
}

#[tokio::test]
async fn comic_info_wins_over_the_file_name() {
    let info = r#"<?xml version="1.0"?><ComicInfo><Title>L'Épéiste noir</Title><Number>7</Number>
        <Writer>Kentaro Miura</Writer><Year>1990</Year><Manga>YesAndRightToLeft</Manga></ComicInfo>"#;
    let f = Fixture::new(|root| {
        archive(
            root,
            "Berserk 01.cbz",
            &[("1.png", &png(2, 3)), ("ComicInfo.xml", info.as_bytes())],
        )
    })
    .await;
    let book = f.ok("/api/books/1").await;
    assert_eq!(book["title"], "Berserk");
    assert_eq!(book["subtitle"], "L'Épéiste noir");
    assert_eq!(book["number"], 7.0);
    assert_eq!(book["author"], "Kentaro Miura");
    assert_eq!(f.ok("/api/books/1/open").await["right_to_left"], true);
}

#[tokio::test]
async fn progress_resumes_finishes_and_moves_to_the_next_volume() {
    let f = Fixture::new(manga).await;
    let series = f.ok("/api/books/series/1").await;
    let id = |n: usize| series["books"][n]["id"].as_i64().unwrap();
    let progress = |n: usize| format!("/api/books/{}/progress", id(n));
    let reading = async || {
        let home = f.ok("/api/home").await;
        home["continue_reading"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["id"].as_i64().unwrap())
            .collect::<Vec<_>>()
    };
    assert!(reading().await.is_empty());

    let (status, _) = f.put(&progress(0), json!({ "section": 1 })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reading().await, [id(0)]);
    assert_eq!(
        f.ok(&format!("/api/books/{}/open", id(0))).await["section"],
        1
    );

    let (_, body) = f.put(&progress(0), json!({ "section": 2 })).await;
    assert_eq!(body, json!({ "progress": 0.0, "read": true }));
    assert_eq!(reading().await, [id(1)], "the next volume");
    assert_eq!(
        f.ok(&format!("/api/books/{}/open", id(0))).await["section"],
        0,
        "a finished book opens at the start"
    );

    let (status, _) = f.put(&progress(0), json!({ "section": 3 })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _) = f
        .put("/api/books/series/1/read", json!({ "read": true }))
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(reading().await.is_empty());
    assert_eq!(f.ok("/api/books?read=true").await["total"], 1);
    assert_eq!(f.ok("/api/books?read=false").await["total"], 0);
    f.put(
        &format!("/api/books/{}/read", id(2)),
        json!({ "read": false }),
    )
    .await;
    assert_eq!(f.ok("/api/books?read=true").await["total"], 0);
}

#[tokio::test]
async fn progress_belongs_to_each_user() {
    let f = Fixture::new(manga).await;
    let other = f.app.create_user(&f.admin, "robin").await;
    f.put("/api/books/1/progress", json!({ "section": 1 }))
        .await;
    f.put("/api/books/1/direction", json!({ "right_to_left": false }))
        .await;
    let (_, open) = f.app.get("/api/books/1/open", Some(&other)).await;
    assert_eq!(open["section"], 0);
    assert_eq!(open["right_to_left"], true);
    assert_eq!(
        f.app.get("/api/books", None).await.0,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn the_reading_direction_goes_for_the_whole_series() {
    let f = Fixture::new(|root| {
        manga(root);
        comic(root, "Akira.cbz");
    })
    .await;
    let books = f.ok("/api/books/series/1").await["books"].clone();
    let (status, _) = f
        .put(
            &format!("/api/books/{}/direction", books[0]["id"]),
            json!({ "right_to_left": false }),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for book in books.as_array().unwrap() {
        let open = f.ok(&format!("/api/books/{}/open", book["id"])).await;
        assert_eq!(open["right_to_left"], false);
    }
    let akira = f.ok("/api/search?q=akira").await["books"][0]["id"].clone();
    f.put(
        &format!("/api/books/{akira}/direction"),
        json!({ "right_to_left": true }),
    )
    .await;
    let open = f.ok(&format!("/api/books/{akira}/open")).await;
    assert_eq!(open["right_to_left"], true);
}

#[tokio::test]
async fn search_finds_series_titles_and_authors() {
    let f = Fixture::new(|root| {
        manga(root);
        dune(root, "Dune.epub", &[]);
    })
    .await;
    for (query, title) in [("bers", "Berserk"), ("dune", "Dune"), ("herbert", "Dune")] {
        let found = f.ok(&format!("/api/search?q={query}")).await["books"].clone();
        assert_eq!(found.as_array().unwrap().len(), 1, "{query}");
        assert_eq!(found[0]["title"], title);
    }
}

#[tokio::test]
async fn rescans_follow_the_files() {
    let f = Fixture::new(manga).await;
    f.put("/api/books/1/progress", json!({ "section": 1 }))
        .await;
    let old = f.ok("/api/books/1/open").await["pages_url"].clone();
    assert_eq!(f.scan().await.files_probed, 0, "nothing new to read");

    // Replaced by a shorter file: read again, the old links are dead.
    let path = f.books().join("Berserk (Miura)/Berserk T01 [Manga FR].cbz");
    archive(
        &f.books(),
        "Berserk (Miura)/Berserk T01 [Manga FR].cbz",
        &[("1.png", &png(2, 3)), ("2.png", &png(2, 3))],
    );
    let later = std::time::SystemTime::now() + std::time::Duration::from_secs(60);
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(later)
        .unwrap();
    assert_eq!(f.scan().await.files_probed, 1);
    let open = f.ok("/api/books/1/open").await;
    assert_eq!(open["pages"].as_array().unwrap().len(), 2);
    assert_eq!(open["section"], 1, "progress stays");
    let old = format!("{}/0", old.as_str().unwrap());
    assert_eq!(f.raw(&old).await.0, StatusCode::NOT_FOUND);

    // Gone, then back.
    let away = f.media.path().join("away.cbz");
    std::fs::rename(&path, &away).unwrap();
    assert_eq!(f.scan().await.newly_missing, 1);
    let (status, _) = f.app.get("/api/books/1", Some(&f.admin)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    std::fs::rename(&away, &path).unwrap();
    f.scan().await;
    assert_eq!(f.ok("/api/books/1/open").await["section"], 1);

    // An unmounted disk is not an empty library.
    std::fs::rename(f.books(), f.media.path().join("unmounted")).unwrap();
    std::fs::create_dir(f.books()).unwrap();
    assert!(scanner::run_scan(&f.app.state, f.library).await.is_err());
    assert_eq!(f.ok("/api/books").await["total"], 1);
}

#[tokio::test]
async fn covers_are_made_once_as_small_jpegs() {
    let f = Fixture::new(|root| {
        comic(root, "Akira.cbz");
        dune(root, "Dune.epub", &[]);
    })
    .await;
    for item in f.ok("/api/books").await["items"].as_array().unwrap() {
        let url = item["cover_url"].as_str().unwrap();
        let (status, headers, bytes) = f.raw(url).await;
        assert_eq!(status, StatusCode::OK, "{item}");
        assert_eq!(headers["content-type"], "image/jpeg");
        assert_eq!(bytes[..2], [0xff, 0xd8]);
    }
    let made = std::fs::read_dir(f.app.state.config.cache_dir.join("books"))
        .unwrap()
        .count();
    assert_eq!(made, 2, "no temporary file left");
}

#[tokio::test]
async fn removing_the_library_removes_its_books_only() {
    let f = Fixture::new(manga).await;
    f.put("/api/books/1/progress", json!({ "section": 1 }))
        .await;
    let phone = f.phone().await;
    f.ask(&phone, 1).await;
    f.downloaded(&phone, &f.plan(&phone).await[0]).await;
    let (status, _) = f
        .app
        .request(
            Method::DELETE,
            &format!("/api/admin/libraries/{}", f.library),
            Some(&f.admin),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for table in [
        "books",
        "book_series",
        "user_book_data",
        "manual_downloads",
        "device_downloads",
    ] {
        let left: i64 =
            sqlx::query_scalar(sqlx::AssertSqlSafe(format!("SELECT COUNT(*) FROM {table}")))
                .fetch_one(&f.app.state.db)
                .await
                .unwrap();
        assert_eq!(left, 0, "{table}");
    }
    assert!(f.books().join("Berserk (Miura)").exists(), "files stay");
}

// ---- Kept on a phone (D132) -----------------------------------------------------------

struct Phone {
    token: String,
    id: i64,
}

impl Fixture {
    /// Alice, on her phone.
    async fn phone(&self) -> Phone {
        let token = self.app.create_user(&self.admin, "alice").await;
        let (_, devices) = self.app.get("/api/me/devices", Some(&token)).await;
        let id = devices[0]["id"].as_i64().unwrap();
        Phone { token, id }
    }

    async fn ask(&self, phone: &Phone, book: i64) {
        let (status, body) = self
            .app
            .post(
                "/api/downloads/manual",
                Some(&phone.token),
                json!({ "device_id": phone.id, "kind": "book", "id": book }),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
    }

    async fn plan(&self, phone: &Phone) -> Vec<Value> {
        let (status, body) = self
            .app
            .post("/api/downloads/plan", Some(&phone.token), json!({}))
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["items"].as_array().unwrap().clone()
    }

    async fn downloaded(&self, phone: &Phone, item: &Value) {
        let (status, body) = self
            .app
            .request(
                Method::PUT,
                &format!("/api/books/{}/downloaded", item["id"]),
                Some(&phone.token),
                Some(json!({ "content_id": item["content_id"] })),
            )
            .await;
        assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    }

    async fn batch(&self, phone: &Phone, records: Value) -> i64 {
        let (status, body) = self
            .app
            .post("/api/progress/batch", Some(&phone.token), records)
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body["applied"].as_i64().unwrap()
    }
}

fn unix_now() -> i64 {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    since.unwrap().as_secs() as i64
}

#[tokio::test]
async fn a_phone_downloads_the_file_as_it_is() {
    let f = Fixture::new(manga).await;
    let phone = f.phone().await;
    assert!(f.plan(&phone).await.is_empty());
    f.ask(&phone, 2).await;

    let plan = f.plan(&phone).await;
    assert_eq!(plan.len(), 1);
    let item = &plan[0];
    assert_eq!(item["kind"], "book");
    assert_eq!(item["status"], "ready", "nothing to prepare");
    assert_eq!(
        item["profile"], "max",
        "the original, whatever videos come in"
    );
    assert_eq!(item["title"], "Berserk");
    assert_eq!(item["number"], 2.0);
    let file = std::fs::read(f.books().join("Berserk (Miura)/Berserk T02 [Manga FR].cbz")).unwrap();
    assert_eq!(item["size_bytes"], file.len());
    let url = item["url"].as_str().unwrap();
    let (status, _, bytes) = f.raw(url).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bytes, file);
    let resumed = Request::get(url)
        .header("Range", "bytes=10-")
        .body(Body::empty())
        .unwrap();
    let resumed = f.app.router.clone().oneshot(resumed).await.unwrap();
    assert_eq!(resumed.status(), StatusCode::PARTIAL_CONTENT);

    f.downloaded(&phone, item).await;
    assert_eq!(f.plan(&phone).await[0]["status"], "downloaded");
    // Seen from the web too.
    let (_, overview) = f
        .app
        .get("/api/downloads/overview", Some(&phone.token))
        .await;
    assert_eq!(overview["devices"][0]["manual"][0]["title"], "Berserk");
    assert_eq!(overview["devices"][0]["manual"][0]["number"], 2.0);
    assert_eq!(overview["devices"][0]["items"][0]["status"], "downloaded");

    // The phone lost it: asked again, it's offered again.
    let body = json!({ "kind": "book", "id": 2 });
    let (status, _) = f
        .app
        .post(
            "/api/downloads/request",
            Some(&phone.token),
            json!({ "kind": "book", "id": 2 }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(f.plan(&phone).await[0]["status"], "ready");

    let (_, cancelled) = f
        .app
        .post("/api/downloads/cancel", Some(&phone.token), body)
        .await;
    assert_eq!(cancelled["removed"], json!(["manual"]));
    assert!(f.plan(&phone).await.is_empty());
}

#[tokio::test]
async fn a_book_says_where_its_files_are() {
    let f = Fixture::new(|root| {
        let zip = std::fs::File::create(root.join("Dune.epub")).unwrap();
        let mut zip = ZipWriter::new(zip);
        let stored =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        zip.add_directory("OEBPS/text", stored).unwrap();
        for (name, bytes) in [
            ("META-INF/container.xml", CONTAINER),
            ("OEBPS/content.opf", OPF),
            ("OEBPS/text/ch 1.xhtml", "<html><body>one</body></html>"),
        ] {
            zip.start_file(name, stored).unwrap();
            zip.write_all(bytes.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
        comic(root, "Akira.cbz");
    })
    .await;
    let shelf = f.ok("/api/books?sort=title").await;
    let id = |i: usize| shelf["items"][i]["id"].as_i64().unwrap();
    let (akira, dune) = (id(0), id(1));

    let book = f.ok(&format!("/api/books/{dune}/offline")).await;
    assert_eq!(
        book["open"]["epub"]["documents"],
        json!(["/OEBPS/text/ch%201.xhtml"])
    );
    let files = book["files"].as_array().unwrap();
    assert_eq!(files.len(), 3, "no folder: {files:?}");
    let chapter = &files[2];
    assert_eq!(chapter["path"], "OEBPS/text/ch 1.xhtml");
    assert_eq!(chapter["name"], "2.xhtml");
    assert_eq!(chapter["deflated"], false);
    let bytes = std::fs::read(f.books().join("Dune.epub")).unwrap();
    let start = chapter["start"].as_u64().unwrap() as usize;
    let end = start + chapter["packed"].as_u64().unwrap() as usize;
    assert_eq!(&bytes[start..end], b"<html><body>one</body></html>");

    let book = f.ok(&format!("/api/books/{akira}/offline")).await;
    assert_eq!(book["open"]["pages"].as_array().unwrap().len(), 3);
    assert_eq!(book["open"]["pages_url"], Value::Null);
    let pages: Vec<_> = book["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| (f["path"].as_str().unwrap(), f["name"].as_str().unwrap()))
        .collect();
    assert_eq!(
        pages,
        [
            ("v/p1.png", "0.png"),
            ("v/p2.png", "1.png"),
            ("v/p10.png", "2.png")
        ]
    );
}

#[tokio::test]
async fn a_replaced_file_downloads_again() {
    let f = Fixture::new(manga).await;
    let phone = f.phone().await;
    f.ask(&phone, 1).await;
    let before = f.plan(&phone).await[0].clone();
    f.downloaded(&phone, &before).await;
    let path = f.books().join("Berserk (Miura)/Berserk T01 [Manga FR].cbz");
    comic(&f.books(), "Berserk (Miura)/Berserk T01 [Manga FR].cbz");
    std::fs::File::open(&path)
        .unwrap()
        .set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(60))
        .unwrap();
    f.scan().await;
    let after = &f.plan(&phone).await[0];
    assert_eq!(after["status"], "ready");
    assert_ne!(after["content_id"], before["content_id"]);
    let (status, _, _) = f.raw(before["url"].as_str().unwrap()).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "the old link is dead");

    // Gone from the disk (a drive unplugged, maybe): the phone keeps its copy.
    f.downloaded(&phone, after).await;
    std::fs::remove_file(path).unwrap();
    f.scan().await;
    let plan = f.plan(&phone).await;
    assert_eq!(plan.len(), 1);
    assert_eq!(plan[0]["status"], "downloaded");
}

#[tokio::test]
async fn only_phones_and_tablets_keep_books() {
    let f = Fixture::new(manga).await;
    let phone = f.phone().await;
    let (status, body) = f
        .app
        .post(
            "/api/auth/login",
            None,
            json!({ "username": "alice", "password": common::PASSWORD,
                    "device": common::device("Mac", "desktop") }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let desktop: i64 =
        sqlx::query_scalar("SELECT id FROM devices WHERE platform = 'desktop' ORDER BY id DESC")
            .fetch_one(&f.app.state.db)
            .await
            .unwrap();
    for (device, book, expected) in [
        (desktop, 1, StatusCode::BAD_REQUEST),
        (phone.id, 99, StatusCode::NOT_FOUND),
    ] {
        let (status, body) = f
            .app
            .post(
                "/api/downloads/manual",
                Some(&phone.token),
                json!({ "device_id": device, "kind": "book", "id": book }),
            )
            .await;
        assert_eq!(status, expected, "{body}");
    }
}

#[tokio::test]
async fn pages_read_offline_count_unless_read_since() {
    let f = Fixture::new(manga).await;
    let phone = f.phone().await;
    let now = unix_now();
    let record = |section: i64, played: bool, at: i64| {
        json!([{ "kind": "book", "id": 1, "section": section, "section_progress": 0.0,
                 "played": played, "at": at }])
    };
    let place = async || {
        let (_, book) = f.app.get("/api/books/1", Some(&phone.token)).await;
        (book["section"].as_i64().unwrap(), book["read"] == true)
    };
    assert_eq!(f.batch(&phone, record(1, false, now - 100)).await, 1);
    assert_eq!(place().await, (1, false));
    assert_eq!(f.batch(&phone, record(0, false, now - 200)).await, 0);
    assert_eq!(place().await, (1, false), "older than what the server has");
    // A page the book doesn't have, a book that isn't there: skipped, the rest goes on.
    assert_eq!(f.batch(&phone, record(40, false, now - 50)).await, 0);
    let mixed = json!([
        { "kind": "book", "id": 99, "section": 0, "played": false, "at": now },
        { "kind": "book", "id": 1, "section": 2, "played": true, "at": now - 40 },
    ]);
    assert_eq!(f.batch(&phone, mixed).await, 1);
    assert_eq!(place().await, (0, true), "finished: back to the start");
}

#[tokio::test]
async fn a_finished_book_leaves_after_a_day_and_comes_back_when_asked() {
    let f = Fixture::new(manga).await;
    let phone = f.phone().await;
    f.ask(&phone, 1).await;
    f.ask(&phone, 2).await;
    let read = async |at: i64| {
        let record = json!([{ "kind": "book", "id": 1, "section": 2, "played": true, "at": at }]);
        assert_eq!(f.batch(&phone, record).await, 1);
    };
    let ids = async || -> Vec<i64> {
        let plan = f.plan(&phone).await;
        plan.iter().map(|i| i["id"].as_i64().unwrap()).collect()
    };
    sqlx::query("UPDATE manual_downloads SET created_at = created_at - 1000000")
        .execute(&f.app.state.db)
        .await
        .unwrap();
    read(unix_now() - 30 * 3600).await;
    assert_eq!(ids().await, [2], "read 30 h ago");
    read(unix_now() - 3600).await;
    assert_eq!(ids().await, [2, 1], "kept a day, first to go");
    read(unix_now()).await;
    sqlx::query("UPDATE user_book_data SET last_read_at = last_read_at - 200000")
        .execute(&f.app.state.db)
        .await
        .unwrap();
    assert_eq!(ids().await, [2]);
    f.ask(&phone, 1).await;
    assert_eq!(ids().await, [2, 1], "to read again");
}

#[tokio::test]
async fn a_phone_keeps_the_next_volumes_of_a_series() {
    let f = Fixture::new(|root| {
        manga(root);
        comic(root, "Akira.cbz");
    })
    .await;
    let phone = f.phone().await;
    let books = f.ok("/api/books").await;
    let series = books["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["kind"] == "series")
        .unwrap()["id"]
        .as_i64()
        .unwrap();
    let detail = f.ok(&format!("/api/books/series/{series}")).await;
    let volume = |i: usize| detail["books"][i]["id"].as_i64().unwrap();
    let keep = async |device: i64, series: i64, more: Value| {
        let mut body = json!({ "device_id": device, "series_id": series });
        body.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        let path = "/api/downloads/book-subscriptions";
        f.app.post(path, Some(&phone.token), body).await.0
    };
    let ids = async || -> Vec<i64> {
        let plan = f.plan(&phone).await;
        plan.iter().map(|i| i["id"].as_i64().unwrap()).collect()
    };

    assert_eq!(
        keep(phone.id, series, json!({ "count": 2 })).await,
        StatusCode::CREATED
    );
    let plan = f.plan(&phone).await;
    assert_eq!(ids().await, [volume(0), volume(1)]);
    assert_eq!(plan[0]["source"], "rolling");
    assert_eq!(plan[0]["profile"], "max");
    assert_eq!(plan[0]["status"], "ready");

    // The first one read: the third takes its place, and it goes a day later.
    f.downloaded(&phone, &plan[0]).await;
    let read = |at: i64| json!([{ "kind": "book", "id": volume(0), "section": 2, "played": true, "at": at }]);
    assert_eq!(f.batch(&phone, read(unix_now() - 60)).await, 1);
    assert_eq!(ids().await, [volume(1), volume(2), volume(0)]);

    // Another number replaces the first.
    assert_eq!(
        keep(phone.id, series, json!({ "all": true })).await,
        StatusCode::CREATED
    );
    assert_eq!(
        keep(phone.id, series, json!({ "count": 1 })).await,
        StatusCode::CREATED
    );
    assert_eq!(ids().await, [volume(1), volume(0)]);
    let overview = async || {
        let path = "/api/downloads/overview";
        let (_, body) = f.app.get(path, Some(&phone.token)).await;
        body["devices"][0]["book_subscriptions"].clone()
    };
    let subscriptions = overview().await;
    assert_eq!(subscriptions.as_array().unwrap().len(), 1);
    assert_eq!(subscriptions[0]["series_title"], "Berserk");
    assert_eq!(subscriptions[0]["count"], 1);

    // Deleting a volume on the phone stops it all; so does the site.
    let (_, cancelled) = f
        .app
        .post(
            "/api/downloads/cancel",
            Some(&phone.token),
            json!({ "kind": "book", "id": volume(1) }),
        )
        .await;
    assert_eq!(cancelled["removed"], json!(["rolling"]));
    assert!(ids().await.is_empty());
    keep(phone.id, series, json!({})).await;
    let id = overview().await[0]["id"].as_i64().unwrap();
    let path = format!("/api/downloads/book-subscriptions/{id}");
    let delete = async |token: &str| {
        let (status, _) = f
            .app
            .request(Method::DELETE, &path, Some(token), None)
            .await;
        status
    };
    assert_eq!(delete(&f.admin).await, StatusCode::NOT_FOUND, "not theirs");
    assert_eq!(delete(&phone.token).await, StatusCode::NO_CONTENT);
    assert!(ids().await.is_empty());

    assert_eq!(keep(phone.id, 99, json!({})).await, StatusCode::NOT_FOUND);
    assert_eq!(
        keep(phone.id, series, json!({ "count": 21 })).await,
        StatusCode::BAD_REQUEST
    );
    sqlx::query("UPDATE devices SET platform = 'desktop' WHERE id = ?")
        .bind(phone.id)
        .execute(&f.app.state.db)
        .await
        .unwrap();
    assert_eq!(
        keep(phone.id, series, json!({})).await,
        StatusCode::BAD_REQUEST,
        "not in the desktop app"
    );
}
