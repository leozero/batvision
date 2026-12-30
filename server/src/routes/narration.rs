//! Comics read aloud (D134): the batches an administrator starts, and what readers play.

use std::io::SeekFrom;

use axum::{
    Json,
    body::Body,
    extract::{Path, Query, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::Response,
};
use percent_encoding::{NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tower::ServiceExt;
use tower_http::services::ServeFile;
use utoipa::{IntoParams, ToSchema};

use super::books::{granted, load_book, token};
use crate::{
    AppState,
    auth::{Admin, CurrentDevice},
    error::{ApiError, ApiResult},
    library::narration::{
        Counts, NarratedPage, NarrationInProgress, NarrationSeries, NarratorProblem,
    },
};

// ---- Administration -----------------------------------------------------------------------

#[derive(Serialize, ToSchema)]
pub struct NarrationOverview {
    /// Whether this server has a narrator (`BATVISION_NARRATOR_URL`).
    pub available: bool,
    pub problem: Option<NarratorProblem>,
    /// Comics that can be read aloud.
    pub books: i64,
    pub ready: i64,
    pub failed: i64,
    /// In the queue, the one being made included.
    pub waiting: i64,
    pub current: Option<NarrationInProgress>,
    pub series: Vec<NarrationSeries>,
}

#[utoipa::path(get, path = "/api/admin/narration", tag = "admin", security(("bearer" = [])),
    responses((status = 200, body = NarrationOverview)))]
pub async fn narration_overview(
    State(state): State<AppState>,
    _: Admin,
) -> ApiResult<Json<NarrationOverview>> {
    let narration = &state.narration;
    let Counts {
        books,
        ready,
        failed,
        waiting,
    } = narration.counts().await?;
    Ok(Json(NarrationOverview {
        available: narration.available(),
        problem: narration.problem().await,
        books,
        ready,
        failed,
        waiting,
        current: narration.in_progress().await?,
        series: narration.series().await?,
    }))
}

#[derive(Deserialize, ToSchema)]
pub struct GenerateNarration {
    /// How many comics to add to the queue, the series being read first; all those left
    /// when absent.
    pub count: Option<i64>,
    /// Only the volumes of this series.
    pub series_id: Option<i64>,
}

#[derive(Serialize, ToSchema)]
pub struct NarrationQueued {
    pub queued: i64,
}

/// Has comics read aloud in the background, one at a time.
#[utoipa::path(post, path = "/api/admin/narration/generate", tag = "admin",
    security(("bearer" = [])), request_body = GenerateNarration,
    responses((status = 200, body = NarrationQueued),
        (status = 409, body = crate::error::ErrorBody)))]
pub async fn generate_narration(
    State(state): State<AppState>,
    _: Admin,
    Json(req): Json<GenerateNarration>,
) -> ApiResult<Json<NarrationQueued>> {
    if !state.narration.available() {
        return Err(ApiError::conflict(
            "no_narrator",
            "this server has no narrator",
        ));
    }
    let queued = state.narration.queue(req.count, req.series_id).await?;
    Ok(Json(NarrationQueued {
        queued: queued as i64,
    }))
}

/// Empties the queue. What is done of the comic being made is kept.
#[utoipa::path(delete, path = "/api/admin/narration/queue", tag = "admin",
    security(("bearer" = [])), responses((status = 204)))]
pub async fn stop_narration(State(state): State<AppState>, _: Admin) -> ApiResult<StatusCode> {
    state.narration.stop().await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---- Readers ------------------------------------------------------------------------------

#[derive(Serialize, ToSchema)]
pub struct BookNarration {
    /// The sound from one byte to another is at `{audio_url}/{start}-{end}.mp3`: cut where
    /// lines start and end, at 64 kbit/s throughout, so that bytes tell the time (8 a ms).
    pub audio_url: String,
    /// The whole comic as one MP3, once made. `?download=true` saves it.
    pub mp3_url: Option<String>,
    /// From the first page. Shorter than the book while it is being made.
    pub pages: Vec<NarratedPage>,
}

/// A comic's panels and lines, page by page.
#[utoipa::path(get, path = "/api/books/{id}/narration", tag = "books", security(("bearer" = [])),
    params(("id" = i64, Path)),
    responses((status = 200, body = BookNarration),
        (status = 404, body = crate::error::ErrorBody)))]
pub async fn book_narration(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path(id): Path<i64>,
) -> ApiResult<Json<BookNarration>> {
    let book = load_book(&state, current.user.id, id).await?;
    let (_, bytes, whole) = state.narration.done(id).await?.ok_or(ApiError::NotFound)?;
    let audio_url = format!("/api/books/narration/{}", token(&state, &book));
    Ok(Json(BookNarration {
        mp3_url: (whole && bytes > 0).then(|| format!("{audio_url}/book.mp3")),
        audio_url,
        pages: state.narration.pages(id).await?,
    }))
}

/// The longest sound, in bytes: the lines of a panel, one after the other (8 minutes).
const LONGEST_SOUND: i64 = 4_000_000;

#[derive(Deserialize, IntoParams)]
pub struct SoundQuery {
    /// Save the whole book as a file rather than play it.
    #[serde(default)]
    pub download: bool,
}

/// Lines that follow each other (`<start>-<end>.mp3`), or the whole comic (`book.mp3`).
#[utoipa::path(get, path = "/api/books/narration/{token}/{name}", tag = "books",
    params(("token" = String, Path), ("name" = String, Path), SoundQuery),
    responses((status = 200, content_type = "audio/mpeg"), (status = 206), (status = 404)))]
pub async fn narration_sound(
    State(state): State<AppState>,
    Path((token, name)): Path<(String, String)>,
    Query(query): Query<SoundQuery>,
    request: Request,
) -> ApiResult<Response> {
    let (id, ..) = granted(&state, &token).await?;
    let (_, bytes, whole) = state.narration.done(id).await?.ok_or(ApiError::NotFound)?;
    let file = state.narration.file(id);
    let name = name.strip_suffix(".mp3").ok_or(ApiError::NotFound)?;
    if name == "book" {
        if !whole {
            return Err(ApiError::NotFound);
        }
        let response = ServeFile::new(file)
            .oneshot(request)
            .await
            .map_err(|e| ApiError::Internal(anyhow::anyhow!("serving file: {e}")))?;
        let mut response = response.map(Body::new);
        if query.download {
            let title = file_title(&state, id).await?;
            let title = utf8_percent_encode(&title, NON_ALPHANUMERIC);
            response.headers_mut().insert(
                header::CONTENT_DISPOSITION,
                HeaderValue::from_str(&format!("attachment; filename*=UTF-8''{title}%2Emp3"))
                    .map_err(anyhow::Error::from)?,
            );
        }
        return Ok(response);
    }
    let (start, end) = name
        .split_once('-')
        .and_then(|(a, b)| Some((a.parse::<i64>().ok()?, b.parse::<i64>().ok()?)))
        .filter(|(start, end)| {
            (0..*end).contains(start) && *end <= bytes && end - start <= LONGEST_SOUND
        })
        .ok_or(ApiError::NotFound)?;
    let read = async {
        let mut file = tokio::fs::File::open(file).await?;
        file.seek(SeekFrom::Start(start as u64)).await?;
        let mut line = vec![0; (end - start) as usize];
        file.read_exact(&mut line).await?;
        Ok::<_, std::io::Error>(line)
    };
    let line = read.await.map_err(anyhow::Error::from)?;
    Ok(partial(line, request.headers()))
}

async fn file_title(state: &AppState, id: i64) -> ApiResult<String> {
    let (title, series, number): (String, Option<String>, Option<f64>) = sqlx::query_as(
        "SELECT b.title, s.title, b.number FROM books b
         LEFT JOIN book_series s ON s.id = b.series_id WHERE b.id = ?",
    )
    .bind(id)
    .fetch_one(&state.db)
    .await?;
    Ok(match (series, number) {
        (Some(series), Some(number)) => format!("{series} {number}"),
        _ => title,
    })
}

/// A short sound, or the part of it asked for: iPhones play nothing from a server that
/// doesn't answer ranges.
fn partial(bytes: Vec<u8>, headers: &HeaderMap) -> Response {
    let length = bytes.len();
    let response = Response::builder()
        .header(header::CONTENT_TYPE, "audio/mpeg")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "private, max-age=86400");
    let range = headers.get(header::RANGE).and_then(|r| r.to_str().ok());
    match range.and_then(|r| parse_range(r, length)) {
        Some((first, last)) => response
            .status(StatusCode::PARTIAL_CONTENT)
            .header(
                header::CONTENT_RANGE,
                format!("bytes {first}-{last}/{length}"),
            )
            .body(Body::from(bytes[first..=last].to_vec())),
        None => response.body(Body::from(bytes)),
    }
    .expect("valid response")
}

/// The first and last byte of a single range; anything else gets the whole.
fn parse_range(range: &str, length: usize) -> Option<(usize, usize)> {
    let (first, last) = range.strip_prefix("bytes=")?.split_once('-')?;
    let (first, last) = match (first, last) {
        ("", suffix) => (length.checked_sub(suffix.parse().ok()?)?, length - 1),
        (first, "") => (first.parse().ok()?, length.checked_sub(1)?),
        (first, last) => (
            first.parse().ok()?,
            last.parse::<usize>().ok()?.min(length.checked_sub(1)?),
        ),
    };
    (first <= last).then_some((first, last))
}

#[cfg(test)]
mod tests {
    use super::parse_range;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-1", 10), Some((0, 1)));
        assert_eq!(parse_range("bytes=4-", 10), Some((4, 9)));
        assert_eq!(parse_range("bytes=4-99", 10), Some((4, 9)));
        assert_eq!(parse_range("bytes=-3", 10), Some((7, 9)));
        for whole in [
            "bytes=10-",
            "bytes=5-2",
            "bytes=-0",
            "bytes=0-1,4-5",
            "lines=1-2",
            "bytes=-",
        ] {
            assert_eq!(parse_range(whole, 10), None, "{whole}");
        }
    }
}
