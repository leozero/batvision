//! Books (D130): browsing, opening one, its pages and files, reading progress.

use std::{collections::HashMap, path::PathBuf, process::Stdio};

use axum::{
    Json,
    body::Body,
    extract::{Path, Query, State},
    http::{StatusCode, header},
    response::Response,
};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use tokio::{process::Command, sync::Semaphore};
use utoipa::{IntoParams, ToSchema};

use super::{
    home::{fold, matching},
    library::SortDirection,
};
use crate::{
    AppState,
    auth::CurrentDevice,
    db::now,
    downloads::service::confirm_book,
    error::{ApiError, ApiResult},
    library::{
        book_files::{self, ANALYSIS_VERSION, PackedFile, TocEntry},
        book_names::{BookFormat, natural_cmp},
        books::{self, Book, BookProblem, Place},
    },
    playback::signing::Grant,
};

#[derive(Debug, Clone, Copy, Serialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BookKind {
    /// Comics and manga: a sequence of images.
    Cbz,
    Epub,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct BookSummary {
    pub id: i64,
    pub format: BookKind,
    pub title: String,
    /// A comic's own title, when it says one.
    pub subtitle: Option<String>,
    /// Volume or issue number.
    pub number: Option<f64>,
    pub author: Option<String>,
    pub year: Option<i64>,
    pub series_id: Option<i64>,
    pub series_title: Option<String>,
    /// Signed; changes when the file does.
    pub cover_url: String,
    /// Pages of a CBZ. `None` until the file has been read.
    pub page_count: Option<i64>,
    /// How far the caller is, 0 to 1 (0 if not started or finished).
    pub progress: f64,
    pub read: bool,
    /// Why it can't be opened, if it can't.
    pub problem: Option<BookProblem>,
    pub added_at: i64,
}

/// A series of books, or a book without one: what the books page shows.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct ShelfItem {
    pub kind: ShelfKind,
    /// Of the series, or of the book.
    pub id: i64,
    pub title: String,
    /// For a book alone: its number, if its name has one.
    pub number: Option<f64>,
    pub author: Option<String>,
    pub cover_url: String,
    /// 1 for a book.
    pub book_count: usize,
    pub unread_count: usize,
    /// How far in the book, or 0 for a series.
    pub progress: f64,
    /// When the latest book was added.
    pub added_at: i64,
}

#[derive(Debug, Clone, Copy, Serialize, ToSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ShelfKind {
    Series,
    Book,
}

/// When the signed URLs made now stop working. The same for a whole day, so that browsers
/// keep what they fetched: 24 to 48 hours away.
fn expiry() -> i64 {
    const DAY: i64 = 24 * 3600;
    (now() / DAY + 2) * DAY
}

pub(super) fn token(state: &AppState, book: &Book) -> String {
    token_for(state, book.id, book.modified_at)
}

fn token_for(state: &AppState, id: i64, modified_at: i64) -> String {
    let grant = Grant::Book {
        b: id,
        m: modified_at,
    };
    state.signer.sign(grant, expiry())
}

fn summary(state: &AppState, book: &Book) -> BookSummary {
    let format = match book.format() {
        BookFormat::Cbz => BookKind::Cbz,
        BookFormat::Epub => BookKind::Epub,
    };
    BookSummary {
        id: book.id,
        format,
        title: book.title.clone(),
        subtitle: book.subtitle.clone(),
        number: book.number,
        author: book.author.clone(),
        year: book.year,
        series_id: book.series_id,
        series_title: book.series_title.clone(),
        cover_url: format!("/api/books/covers/{}", token(state, book)),
        page_count: book.section_count.filter(|_| format == BookKind::Cbz),
        progress: book.progress,
        read: book.read,
        problem: book.problem(),
        added_at: book.added_at,
    }
}

/// Series and lone books, from books in reading order.
fn shelve(state: &AppState, books: &[Book]) -> Vec<ShelfItem> {
    let mut series: HashMap<i64, Vec<&Book>> = HashMap::new();
    let mut shelf = Vec::new();
    for book in books {
        match book.series_id {
            Some(id) => series.entry(id).or_default().push(book),
            None => shelf.push(shelf_book(state, book)),
        }
    }
    shelf.extend(series.into_iter().map(|(id, volumes)| {
        // Volumes by several people are nobody's.
        let author = volumes[0]
            .author
            .clone()
            .filter(|a| volumes.iter().all(|b| b.author.as_ref() == Some(a)));
        ShelfItem {
            kind: ShelfKind::Series,
            id,
            title: volumes[0].series_title.clone().unwrap_or_default(),
            number: None,
            author,
            cover_url: format!("/api/books/covers/{}", token(state, volumes[0])),
            book_count: volumes.len(),
            unread_count: volumes.iter().filter(|b| !b.read).count(),
            progress: 0.0,
            added_at: volumes.iter().map(|b| b.added_at).max().unwrap_or_default(),
        }
    }));
    shelf
}

fn shelf_book(state: &AppState, book: &Book) -> ShelfItem {
    ShelfItem {
        kind: ShelfKind::Book,
        id: book.id,
        title: book.title.clone(),
        number: book.number,
        author: book.author.clone(),
        cover_url: format!("/api/books/covers/{}", token(state, book)),
        book_count: 1,
        unread_count: usize::from(!book.read),
        progress: book.progress,
        added_at: book.added_at,
    }
}

// ---- Browsing ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Deserialize, ToSchema, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BookSort {
    /// A to Z by default.
    #[default]
    Title,
    /// Most recently added first by default.
    Added,
}

#[derive(Deserialize, IntoParams)]
pub struct ShelfQuery {
    pub library_id: Option<i64>,
    #[serde(default)]
    #[param(inline)]
    pub sort: BookSort,
    #[param(inline)]
    pub order: Option<SortDirection>,
    /// Default 50, max 200.
    pub limit: Option<usize>,
    pub offset: Option<usize>,
    /// Only what the caller has read (`true`) or not yet (`false`); everything when
    /// absent. A series counts as read once all its books are.
    pub read: Option<bool>,
}

#[derive(Serialize, ToSchema)]
pub struct ShelfPage {
    pub items: Vec<ShelfItem>,
    pub total: usize,
}

#[utoipa::path(get, path = "/api/books", tag = "books", security(("bearer" = [])),
    params(ShelfQuery), responses((status = 200, body = ShelfPage)))]
pub async fn shelf(
    State(state): State<AppState>,
    current: CurrentDevice,
    Query(q): Query<ShelfQuery>,
) -> ApiResult<Json<ShelfPage>> {
    let mut books = books::load(&state.db, current.user.id, None, None).await?;
    if let Some(library) = q.library_id {
        books.retain(|b| b.library_id == library);
    }
    let mut items = shelve(&state, &books);
    if let Some(read) = q.read {
        items.retain(|i| (i.unread_count == 0) == read);
    }
    let natural = match q.sort {
        BookSort::Title => SortDirection::Asc,
        BookSort::Added => SortDirection::Desc,
    };
    // By title first: books added together (a first scan) stay in that order.
    items.sort_by_cached_key(|i| SortTitle(fold(&i.title), i.number.unwrap_or(0.0), i.id));
    if q.sort == BookSort::Added {
        items.sort_by_key(|i| i.added_at);
    }
    if q.order.unwrap_or(natural) == SortDirection::Desc {
        items.reverse();
    }
    let total = items.len();
    let items = items
        .into_iter()
        .skip(q.offset.unwrap_or(0))
        .take(q.limit.unwrap_or(50).clamp(1, 200))
        .collect();
    Ok(Json(ShelfPage { items, total }))
}

/// Titles in natural order, then by number.
#[derive(PartialEq)]
struct SortTitle(String, f64, i64);
impl Eq for SortTitle {}
impl PartialOrd for SortTitle {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for SortTitle {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        natural_cmp(&self.0, &other.0)
            .then_with(|| self.1.total_cmp(&other.1))
            .then_with(|| self.2.cmp(&other.2))
    }
}

#[derive(Serialize, ToSchema)]
pub struct BookSeriesDetail {
    pub id: i64,
    pub title: String,
    pub author: Option<String>,
    pub summary: Option<String>,
    /// In reading order.
    pub books: Vec<BookSummary>,
    /// The book to go on with: the one in progress, else the first unread, else the first.
    pub next_id: Option<i64>,
}

#[utoipa::path(get, path = "/api/books/series/{id}", tag = "books", security(("bearer" = [])),
    params(("id" = i64, Path)),
    responses((status = 200, body = BookSeriesDetail), (status = 404, body = crate::error::ErrorBody)))]
pub async fn book_series(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path(id): Path<i64>,
) -> ApiResult<Json<BookSeriesDetail>> {
    let volumes = books::load(&state.db, current.user.id, None, Some(id)).await?;
    let first = volumes.first().ok_or(ApiError::NotFound)?;
    let next = books::continue_reading(&volumes)
        .first()
        .copied()
        .or_else(|| volumes.iter().find(|b| !b.read))
        .unwrap_or(first);
    let item = shelve(&state, &volumes).pop().ok_or(ApiError::NotFound)?;
    Ok(Json(BookSeriesDetail {
        id,
        title: item.title,
        author: item.author,
        summary: load_summary(&state, first.id).await?,
        next_id: Some(next.id),
        books: volumes.iter().map(|b| summary(&state, b)).collect(),
    }))
}

async fn load_summary(state: &AppState, id: i64) -> ApiResult<Option<String>> {
    Ok(sqlx::query_scalar("SELECT summary FROM books WHERE id = ?")
        .bind(id)
        .fetch_one(&state.db)
        .await?)
}

pub(super) async fn load_book(state: &AppState, user_id: i64, id: i64) -> ApiResult<Book> {
    books::load(&state.db, user_id, Some(id), None)
        .await?
        .pop()
        .ok_or(ApiError::NotFound)
}

#[derive(Serialize, ToSchema)]
pub struct BookDetail {
    #[serde(flatten)]
    pub book: BookSummary,
    pub summary: Option<String>,
    pub language: Option<String>,
    pub size_bytes: i64,
    /// Where the caller is: page of a CBZ or document of an EPUB, and how far in it.
    pub section: i64,
    pub section_progress: f64,
    pub right_to_left: bool,
}

#[utoipa::path(get, path = "/api/books/{id}", tag = "books", security(("bearer" = [])),
    params(("id" = i64, Path)),
    responses((status = 200, body = BookDetail), (status = 404, body = crate::error::ErrorBody)))]
pub async fn book(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path(id): Path<i64>,
) -> ApiResult<Json<BookDetail>> {
    let book = load_book(&state, current.user.id, id).await?;
    Ok(Json(BookDetail {
        summary: load_summary(&state, id).await?,
        language: book.language.clone(),
        size_bytes: book.size_bytes,
        section: book.section,
        section_progress: book.section_progress,
        right_to_left: book.right_to_left,
        book: summary(&state, &book),
    }))
}

/// Home's rows: what to go on reading, and the latest books.
pub async fn home_rows(
    state: &AppState,
    user_id: i64,
) -> ApiResult<(Vec<BookSummary>, Vec<ShelfItem>)> {
    let books = books::load(&state.db, user_id, None, None).await?;
    let reading = books::continue_reading(&books)
        .into_iter()
        .take(20)
        .map(|b| summary(state, b))
        .collect();
    let mut recent = shelve(state, &books);
    recent.sort_by_cached_key(|i| (std::cmp::Reverse(i.added_at), fold(&i.title), i.id));
    recent.truncate(20);
    Ok((reading, recent))
}

/// The series and books whose title or author contains `needle` (already folded). A
/// comic's volume is found through its series; an ebook has a title of its own.
pub async fn search(state: &AppState, user_id: i64, needle: &str) -> ApiResult<Vec<ShelfItem>> {
    let books = books::load(&state.db, user_id, None, None).await?;
    let series = books
        .iter()
        .filter_map(|b| Some((b.series_id?, b.series_title.clone())))
        .collect();
    let own = books
        .iter()
        .filter(|b| b.series_id.is_none() || b.format() == BookFormat::Epub)
        .flat_map(|b| [(b.id, Some(b.title.clone())), (b.id, b.author.clone())])
        .collect();
    let (series, own) = (matching(series, needle), matching(own, needle));
    let mut found: Vec<ShelfItem> = shelve(state, &books)
        .into_iter()
        .filter(|i| i.kind == ShelfKind::Series && series.contains(&i.id))
        .collect();
    found.sort_by_key(|i| series.iter().position(|id| *id == i.id));
    found.extend(
        own.iter()
            .filter_map(|id| books.iter().find(|b| b.id == *id))
            .map(|b| shelf_book(state, b)),
    );
    Ok(found)
}

// ---- Reading ------------------------------------------------------------------------------

#[derive(Serialize, ToSchema)]
pub struct PageSize {
    pub width: u32,
    pub height: u32,
}

#[derive(Serialize, ToSchema)]
pub struct EpubContent {
    /// Signed URLs of the documents, in reading order. Their links are relative to them.
    pub documents: Vec<String>,
    /// Size of each document, to tell how far in the book it is.
    pub sizes: Vec<u64>,
    pub toc: Vec<TocEntry>,
}

/// Everything a reader needs to show a book.
#[derive(Serialize, ToSchema)]
pub struct OpenBook {
    pub book: BookSummary,
    /// The caller's choice, else what the file says.
    pub right_to_left: bool,
    /// Where the caller is: page of a CBZ or document of an EPUB, and how far in it.
    pub section: i64,
    pub section_progress: f64,
    /// CBZ: page `n` (from 0) is at `{pages_url}/{n}`.
    pub pages_url: Option<String>,
    pub pages: Vec<PageSize>,
    pub epub: Option<EpubContent>,
    /// Pages, from the first, that can be read panel by panel and aloud (D134).
    pub narrated_pages: i64,
    pub previous_id: Option<i64>,
    pub next_id: Option<i64>,
}

/// What a path keeps as is; the rest is percent-encoded.
const PATH: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'/')
    .remove(b'.')
    .remove(b'-')
    .remove(b'_')
    .remove(b'~');

fn unreadable(book: &Book) -> ApiError {
    match book.problem() {
        Some(BookProblem::Protected) => {
            ApiError::conflict("protected_book", "this book is protected by DRM")
        }
        _ => ApiError::conflict("unreadable_file", "cannot read the file"),
    }
}

/// Runs a read of a book's file off the async runtime. What went wrong (with the path on
/// the server) is only logged.
async fn reading<T: Send + 'static>(
    read: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> ApiResult<T> {
    tokio::task::spawn_blocking(read)
        .await
        .map_err(anyhow::Error::from)?
        .map_err(|err| {
            tracing::warn!(error = %format!("{err:#}"), "book not readable");
            ApiError::conflict("unreadable_file", "cannot read the file")
        })
}

#[utoipa::path(get, path = "/api/books/{id}/open", tag = "books", security(("bearer" = [])),
    params(("id" = i64, Path)),
    responses(
        (status = 200, body = OpenBook),
        (status = 404, body = crate::error::ErrorBody),
        (status = 409, body = crate::error::ErrorBody)))]
pub async fn open(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path(id): Path<i64>,
) -> ApiResult<Json<OpenBook>> {
    let book = readable_book(&state, current.user.id, id).await?;
    let token = token(&state, &book);
    let mut open = open_book(&state, current.user.id, &book).await?;
    match &mut open.epub {
        Some(epub) => {
            for document in &mut epub.documents {
                *document = format!("/api/books/files/{token}{document}");
            }
        }
        None => {
            open.pages_url = Some(format!("/api/books/pages/{token}"));
            open.narrated_pages = state.narration.done(id).await?.map_or(0, |(n, ..)| n);
        }
    }
    Ok(Json(open))
}

/// A book that can be opened, read first if the scan didn't get to it yet.
async fn readable_book(state: &AppState, user_id: i64, id: i64) -> ApiResult<Book> {
    let mut book = load_book(state, user_id, id).await?;
    if book.analysis < ANALYSIS_VERSION {
        books::analyze_book(&state.db, &state.config.media_dir, id).await?;
        book = load_book(state, user_id, id).await?;
    }
    if book.error.is_some() {
        return Err(unreadable(&book));
    }
    Ok(book)
}

/// What a reader needs, but for the address of the content: an EPUB's documents are paths
/// from the root of its archive.
async fn open_book(state: &AppState, user_id: i64, book: &Book) -> ApiResult<OpenBook> {
    let id = book.id;
    let (mut pages, mut epub) = (Vec::new(), None);
    match book.format() {
        BookFormat::Cbz => {
            let sizes: Vec<[u32; 2]> =
                serde_json::from_str(&sections(state, id).await?).map_err(anyhow::Error::from)?;
            pages = sizes
                .into_iter()
                .map(|[width, height]| PageSize { width, height })
                .collect();
        }
        BookFormat::Epub => {
            let file = book.file(&state.config.media_dir);
            let outline = reading(move || book_files::epub_outline(&file)).await?;
            epub = Some(EpubContent {
                sizes: serde_json::from_str(&sections(state, id).await?)
                    .map_err(anyhow::Error::from)?,
                documents: outline
                    .sections
                    .iter()
                    .map(|s| format!("/{}", utf8_percent_encode(s, PATH)))
                    .collect(),
                toc: outline.toc,
            });
        }
    }
    let (mut previous_id, mut next_id) = (None, None);
    if let Some(series) = book.series_id {
        let volumes = books::load(&state.db, user_id, None, Some(series)).await?;
        if let Some(at) = volumes.iter().position(|b| b.id == id) {
            previous_id = at.checked_sub(1).map(|i| volumes[i].id);
            next_id = volumes.get(at + 1).map(|b| b.id);
        }
    }
    Ok(OpenBook {
        right_to_left: book.right_to_left,
        section: book.section,
        section_progress: book.section_progress,
        pages_url: None,
        narrated_pages: 0,
        pages,
        epub,
        previous_id,
        next_id,
        book: summary(state, book),
    })
}

// ---- Kept on a device (D132) ----------------------------------------------------------------

/// What a device's download plan says of a book.
pub struct BookToDownload {
    pub title: String,
    pub subtitle: Option<String>,
    pub number: Option<f64>,
    pub series_id: Option<i64>,
    pub cover_url: String,
    pub size_bytes: i64,
    pub content_id: String,
    /// `None` when it can't be read: damaged, protected, or gone from the disk.
    pub url: Option<String>,
}

/// The books of a device's plan, those whose file is missing included: the device keeps
/// its copy of them.
pub async fn to_download(
    state: &AppState,
    ids: Vec<i64>,
) -> ApiResult<HashMap<i64, BookToDownload>> {
    #[derive(sqlx::FromRow)]
    struct Row {
        id: i64,
        format: String,
        title: String,
        subtitle: Option<String>,
        number: Option<f64>,
        author: Option<String>,
        series_id: Option<i64>,
        series_title: Option<String>,
        size_bytes: i64,
        modified_at: i64,
        readable: bool,
    }
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT b.id, b.format, b.title, b.subtitle, b.number, b.author, b.series_id,
           s.title AS series_title, b.size_bytes, b.modified_at,
           b.error IS NULL AND b.missing_since IS NULL AS readable
         FROM books b LEFT JOIN book_series s ON s.id = b.series_id
         WHERE b.id IN (SELECT value FROM json_each(?))",
    )
    .bind(serde_json::to_string(&ids).map_err(anyhow::Error::from)?)
    .fetch_all(&state.db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|b| {
            let token = token_for(state, b.id, b.modified_at);
            // As everywhere: a comic goes by its series and volume, an ebook by its title.
            let comic = b.format == BookFormat::Cbz.as_str();
            let book = BookToDownload {
                title: b.series_title.filter(|_| comic).unwrap_or(b.title),
                subtitle: if comic { b.subtitle } else { b.author },
                number: b.number.filter(|_| comic),
                series_id: b.series_id,
                cover_url: format!("/api/books/covers/{token}"),
                size_bytes: b.size_bytes,
                content_id: books::content_id(b.id, b.modified_at),
                url: b.readable.then(|| format!("/api/downloads/file/{token}")),
            };
            (b.id, book)
        })
        .collect())
}

/// What a device keeps with the file, to read it without the server.
#[derive(Serialize, ToSchema)]
pub struct OfflineBook {
    /// The file this describes, as in the download plan.
    pub content_id: String,
    /// `pages_url` is `null`, and an EPUB's documents are paths from its root.
    pub open: OpenBook,
    /// Where each file is in the archive. CBZ: the pages, in order.
    pub files: Vec<PackedFile>,
}

#[utoipa::path(get, path = "/api/books/{id}/offline", tag = "books", security(("bearer" = [])),
    params(("id" = i64, Path)),
    responses(
        (status = 200, body = OfflineBook),
        (status = 404, body = crate::error::ErrorBody),
        (status = 409, body = crate::error::ErrorBody)))]
pub async fn offline(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path(id): Path<i64>,
) -> ApiResult<Json<OfflineBook>> {
    let book = readable_book(&state, current.user.id, id).await?;
    let (file, format) = (book.file(&state.config.media_dir), book.format());
    Ok(Json(OfflineBook {
        content_id: books::content_id(id, book.modified_at),
        open: open_book(&state, current.user.id, &book).await?,
        files: reading(move || book_files::packed_files(&file, format)).await?,
    }))
}

#[derive(Deserialize, ToSchema)]
pub struct DownloadedRequest {
    /// The file it has, from the download plan.
    pub content_id: String,
}

/// This device has the book.
#[utoipa::path(put, path = "/api/books/{id}/downloaded", tag = "books",
    security(("bearer" = [])), params(("id" = i64, Path)), request_body = DownloadedRequest,
    responses((status = 204), (status = 404, body = crate::error::ErrorBody)))]
pub async fn downloaded(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path(id): Path<i64>,
    Json(req): Json<DownloadedRequest>,
) -> ApiResult<StatusCode> {
    confirm_book(&state, current.device_id, id, &req.content_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn sections(state: &AppState, id: i64) -> ApiResult<String> {
    books::sections(&state.db, id)
        .await?
        .ok_or_else(|| ApiError::conflict("unreadable_file", "the book hasn't been read yet"))
}

#[derive(Deserialize, ToSchema)]
pub struct BookProgressRequest {
    /// The page (CBZ: the last one on screen) or document (EPUB) being read.
    pub section: usize,
    /// How far in the document, 0 to 1. Ignored for a CBZ.
    #[serde(default)]
    pub section_progress: f64,
    /// The last page of the book is on screen.
    #[serde(default)]
    pub finished: bool,
}

#[derive(Serialize, ToSchema)]
pub struct BookProgress {
    pub progress: f64,
    pub read: bool,
}

/// Saves where the caller is in a book. Finishing it marks it read, and the next time it
/// opens at the start.
#[utoipa::path(put, path = "/api/books/{id}/progress", tag = "books", security(("bearer" = [])),
    params(("id" = i64, Path)), request_body = BookProgressRequest,
    responses(
        (status = 200, body = BookProgress),
        (status = 400, body = crate::error::ErrorBody),
        (status = 404, body = crate::error::ErrorBody)))]
pub async fn save_progress(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path(id): Path<i64>,
    Json(req): Json<BookProgressRequest>,
) -> ApiResult<Json<BookProgress>> {
    let book = load_book(&state, current.user.id, id).await?;
    let place = Place {
        section: req.section,
        inside: req.section_progress,
        finished: req.finished,
    };
    let sections = sections(&state, id).await?;
    let (progress, read) =
        books::save_place(&state.db, current.user.id, &book, &sections, place, now())
            .await
            .map_err(|e| ApiError::bad_request("invalid_position", e.to_string()))??;
    Ok(Json(BookProgress { progress, read }))
}

#[derive(Deserialize, ToSchema)]
pub struct SetReadRequest {
    pub read: bool,
}

async fn set_read(state: &AppState, user_id: i64, ids: &[i64], read: bool) -> ApiResult<()> {
    let ids = serde_json::to_string(ids).map_err(anyhow::Error::from)?;
    // Unread: as if never opened, but for the reading direction.
    sqlx::query(
        "INSERT INTO user_book_data (user_id, book_id, read, last_read_at)
         SELECT ?1, value, ?3, CASE WHEN ?3 THEN ?4 END FROM json_each(?2) WHERE true
         ON CONFLICT (user_id, book_id) DO UPDATE SET section = 0, section_progress = 0,
           progress = 0, read = excluded.read, last_read_at = excluded.last_read_at",
    )
    .bind(user_id)
    .bind(ids)
    .bind(read)
    .bind(now())
    .execute(&state.db)
    .await?;
    Ok(())
}

#[utoipa::path(put, path = "/api/books/{id}/read", tag = "books", security(("bearer" = [])),
    params(("id" = i64, Path)), request_body = SetReadRequest,
    responses((status = 204), (status = 404, body = crate::error::ErrorBody)))]
pub async fn set_book_read(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path(id): Path<i64>,
    Json(req): Json<SetReadRequest>,
) -> ApiResult<StatusCode> {
    load_book(&state, current.user.id, id).await?;
    set_read(&state, current.user.id, &[id], req.read).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Marks every book of a series as (un)read.
#[utoipa::path(put, path = "/api/books/series/{id}/read", tag = "books",
    security(("bearer" = [])), params(("id" = i64, Path)), request_body = SetReadRequest,
    responses((status = 204), (status = 404, body = crate::error::ErrorBody)))]
pub async fn set_series_read(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path(id): Path<i64>,
    Json(req): Json<SetReadRequest>,
) -> ApiResult<StatusCode> {
    let volumes = books::load(&state.db, current.user.id, None, Some(id)).await?;
    if volumes.is_empty() {
        return Err(ApiError::NotFound);
    }
    let ids: Vec<i64> = volumes.iter().map(|b| b.id).collect();
    set_read(&state, current.user.id, &ids, req.read).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, ToSchema)]
pub struct DirectionRequest {
    pub right_to_left: bool,
}

/// Picks the reading direction, for the caller: of the whole series when there is one.
#[utoipa::path(put, path = "/api/books/{id}/direction", tag = "books",
    security(("bearer" = [])), params(("id" = i64, Path)), request_body = DirectionRequest,
    responses((status = 204), (status = 404, body = crate::error::ErrorBody)))]
pub async fn set_direction(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path(id): Path<i64>,
    Json(req): Json<DirectionRequest>,
) -> ApiResult<StatusCode> {
    let book = load_book(&state, current.user.id, id).await?;
    let (sql, target) = match book.series_id {
        Some(series) => (
            "INSERT INTO user_book_series_data (user_id, series_id, right_to_left)
             VALUES (?, ?, ?)
             ON CONFLICT (user_id, series_id) DO UPDATE SET right_to_left = excluded.right_to_left",
            series,
        ),
        None => (
            "INSERT INTO user_book_data (user_id, book_id, right_to_left) VALUES (?, ?, ?)
             ON CONFLICT (user_id, book_id) DO UPDATE SET right_to_left = excluded.right_to_left",
            id,
        ),
    };
    sqlx::query(sql)
        .bind(current.user.id)
        .bind(target)
        .bind(req.right_to_left)
        .execute(&state.db)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---- Content (signed URLs: `<img>` can't send an Authorization header) ----------------------

/// The file a token gives access to, if it's still the one it was made for.
pub(super) async fn granted(
    state: &AppState,
    token: &str,
) -> ApiResult<(i64, i64, PathBuf, BookFormat)> {
    let Some(Grant::Book { b, m }) = state.signer.verify(token, now()) else {
        return Err(ApiError::NotFound);
    };
    let path: String = sqlx::query_scalar(
        "SELECT path FROM books WHERE id = ? AND modified_at = ? AND missing_since IS NULL",
    )
    .bind(b)
    .bind(m)
    .fetch_optional(&state.db)
    .await?
    .ok_or(ApiError::NotFound)?;
    let path = state.config.media_dir.join(path);
    let format = BookFormat::of(&path).ok_or(ApiError::NotFound)?;
    Ok((b, m, path, format))
}

fn content(kind: &'static str, bytes: Vec<u8>) -> Response {
    Response::builder()
        .header(header::CONTENT_TYPE, kind)
        // The URL changes with the file.
        .header(header::CACHE_CONTROL, "private, max-age=86400, immutable")
        .body(Body::from(bytes))
        .expect("valid response")
}

/// A page of a CBZ, from 0.
#[utoipa::path(get, path = "/api/books/pages/{token}/{page}", tag = "books",
    params(("token" = String, Path), ("page" = usize, Path)),
    responses((status = 200, content_type = "image/jpeg"), (status = 404)))]
pub async fn page(
    State(state): State<AppState>,
    Path((token, page)): Path<(String, usize)>,
) -> ApiResult<Response> {
    let (_, _, file, format) = granted(&state, &token).await?;
    if format != BookFormat::Cbz {
        return Err(ApiError::NotFound);
    }
    let (kind, bytes) = reading(move || book_files::comic_page(&file, page))
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok(content(kind, bytes))
}

/// A file inside an EPUB: a document, an image, a style, a font.
#[utoipa::path(get, path = "/api/books/files/{token}/{path}", tag = "books",
    params(("token" = String, Path), ("path" = String, Path)),
    responses((status = 200, content_type = "application/xhtml+xml"), (status = 404)))]
pub async fn book_file(
    State(state): State<AppState>,
    Path((token, path)): Path<(String, String)>,
) -> ApiResult<Response> {
    let (_, _, file, format) = granted(&state, &token).await?;
    if format != BookFormat::Epub {
        return Err(ApiError::NotFound);
    }
    let kind = book_files::content_type(&path);
    let bytes = reading(move || book_files::epub_file(&file, &path))
        .await?
        .ok_or(ApiError::NotFound)?;
    Ok(content(kind, bytes))
}

/// Covers made at the same time: a page of a hundred new ones doesn't take the processor
/// from what plays.
static COVERS: Semaphore = Semaphore::const_new(2);

/// The cover, as a JPEG 480 pixels wide at most, made the first time and kept in the cache.
#[utoipa::path(get, path = "/api/books/covers/{token}", tag = "books",
    params(("token" = String, Path)),
    responses((status = 200, content_type = "image/jpeg"), (status = 404)))]
pub async fn cover(
    State(state): State<AppState>,
    Path(token): Path<String>,
) -> ApiResult<Response> {
    let (id, modified, file, format) = granted(&state, &token).await?;
    let dir = state.config.cache_dir.join("books");
    let cached = dir.join(format!("{id}_{modified}.jpg"));
    if let Ok(bytes) = tokio::fs::read(&cached).await {
        return Ok(content("image/jpeg", bytes));
    }
    let _permit = COVERS.acquire().await.map_err(anyhow::Error::from)?;
    // Made while this one waited.
    if let Ok(bytes) = tokio::fs::read(&cached).await {
        return Ok(content("image/jpeg", bytes));
    }
    let original = reading(move || book_files::cover(&file, format))
        .await?
        .ok_or(ApiError::NotFound)?;
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(anyhow::Error::from)?;
    // Names of their own, renamed once whole: a reader never sees half a cover.
    let name = crate::auth::crypto::random_token("");
    let (source, tmp) = (
        dir.join(format!("{name}.src")),
        dir.join(format!("{name}.tmp")),
    );
    let made = async {
        tokio::fs::write(&source, &original).await?;
        let output = Command::new(&state.config.ffmpeg)
            .args(["-v", "error", "-y", "-i"])
            .arg(&source)
            .args(["-frames:v", "1", "-vf", "scale='min(480,iw)':-2"])
            .args(["-q:v", "4", "-f", "mjpeg"])
            .arg(&tmp)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output();
        let output = tokio::time::timeout(std::time::Duration::from_secs(30), output).await??;
        anyhow::ensure!(
            output.status.success(),
            "ffmpeg: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        tokio::fs::rename(&tmp, &cached).await?;
        anyhow::Ok(tokio::fs::read(&cached).await?)
    }
    .await;
    let _ = tokio::fs::remove_file(&source).await;
    match made {
        Ok(bytes) => Ok(content("image/jpeg", bytes)),
        Err(err) => {
            let _ = tokio::fs::remove_file(&tmp).await;
            tracing::warn!(book = id, error = %format!("{err:#}"), "no cover");
            Err(ApiError::NotFound)
        }
    }
}
