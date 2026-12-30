//! Comics read aloud (D134): the narrator, a service of its own with the graphics card,
//! finds the panels and bubbles of a few pages and says them; this queue sends it the
//! books an administrator asks for and keeps the result, one MP3 per book. Books take a
//! quarter of an hour or more: the queue and the pages done are in the database, and a
//! restart goes on where it was.

use std::{
    io::{Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;
use utoipa::ToSchema;

use super::book_files;
use crate::db::{Db, now};

/// Pages sent at once: the narrator works on their lines together.
const PAGES_AT_ONCE: i64 = 4;
/// Longest a few pages may take, the narrator's models loading included.
const TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Before asking again a narrator that can't answer now.
const RETRY: Duration = Duration::from_secs(30);
/// Failures in a row on the same pages before the book is given up.
const ATTEMPTS: u32 = 3;

/// SQL condition: `b` (a `books` row) is a comic that can be read aloud.
macro_rules! comic {
    () => {
        "b.format = 'cbz' AND b.missing_since IS NULL AND b.error IS NULL
         AND b.section_count > 0"
    };
}

/// SQL condition: `n` (a `narrations` row) was made from the file `b` has now.
macro_rules! current {
    () => {
        "n.size_bytes = b.size_bytes AND n.modified_at = b.modified_at"
    };
}

/// [left, top, width, height], each from 0 to 1 of the page.
pub type Area = [f64; 4];

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct NarratedLine {
    /// Index in the page's panels; `None` when the page has none.
    pub panel: Option<usize>,
    /// Its bubble.
    #[schema(value_type = Vec<f64>)]
    pub area: Area,
    pub text: String,
    /// Where it is in the book's MP3, in bytes.
    pub start: i64,
    pub end: i64,
}

/// A page's panels and lines, in reading order.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct NarratedPage {
    #[schema(value_type = Vec<Vec<f64>>)]
    pub panels: Vec<Area>,
    pub lines: Vec<NarratedLine>,
}

/// What keeps the narrator from working.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum NarratorProblem {
    /// It doesn't answer.
    Unreachable,
    /// It is installing its libraries (the first start).
    Starting,
    /// Something else fills the graphics card's memory.
    GpuBusy,
}

// ---- The narrator's answers ---------------------------------------------------------------

#[derive(Deserialize)]
struct Answer {
    pages: Vec<AnswerPage>,
}

#[derive(Deserialize)]
struct AnswerPage {
    panels: Vec<Area>,
    lines: Vec<AnswerLine>,
}

#[derive(Deserialize)]
struct AnswerLine {
    panel: Option<usize>,
    #[serde(rename = "box")]
    area: Area,
    text: String,
    mp3: String,
}

#[derive(Deserialize)]
struct Health {
    problem: Option<NarratorProblem>,
}

enum Asked {
    Pages(Vec<AnswerPage>),
    /// Later, nothing is wrong with these pages.
    NotNow(NarratorProblem),
}

// ---- Counts -------------------------------------------------------------------------------

/// How the comics of a series stand, or those without one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, sqlx::FromRow, ToSchema)]
pub struct NarrationSeries {
    pub id: i64,
    pub title: String,
    pub books: i64,
    pub ready: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, sqlx::FromRow)]
pub struct Counts {
    pub books: i64,
    pub ready: i64,
    pub failed: i64,
    pub waiting: i64,
}

/// The book being made.
#[derive(Debug, Clone, PartialEq, Serialize, sqlx::FromRow, ToSchema)]
pub struct NarrationInProgress {
    pub book_id: i64,
    pub title: String,
    pub series_title: Option<String>,
    /// Volume or issue number.
    pub number: Option<f64>,
    pub pages_done: i64,
    pub pages: i64,
}

#[derive(sqlx::FromRow)]
struct Job {
    book_id: i64,
    path: String,
    pages: i64,
    language: Option<String>,
    right_to_left: bool,
    size_bytes: i64,
    modified_at: i64,
    /// What is done was made from this very file.
    current: bool,
    pages_done: i64,
    audio_bytes: i64,
}

pub struct Narration {
    db: Db,
    media_dir: PathBuf,
    root: PathBuf,
    http: reqwest::Client,
    /// The narrator's address; without it nothing can be asked for.
    url: Option<String>,
    default_language: String,
    current: Mutex<Option<i64>>,
    wake: Notify,
}

impl Narration {
    pub fn new(
        db: Db,
        media_dir: PathBuf,
        root: PathBuf,
        url: Option<&str>,
        default_language: &str,
    ) -> Self {
        Self {
            db,
            media_dir,
            root,
            http: reqwest::Client::builder()
                .timeout(TIMEOUT)
                .build()
                .expect("HTTP client"),
            url: url.map(|u| u.trim_end_matches('/').to_owned()),
            default_language: default_language.to_owned(),
            current: Mutex::default(),
            wake: Notify::new(),
        }
    }

    pub fn available(&self) -> bool {
        self.url.is_some()
    }

    /// The book's MP3, whole or not.
    pub fn file(&self, book_id: i64) -> PathBuf {
        self.root.join(format!("{book_id}.mp3"))
    }

    // ---- Asked by administrators ----------------------------------------------------------

    /// Queues up to `limit` comics not read aloud yet, of one series or of all: those
    /// already begun, then the series read last, their unread volumes first. All of them
    /// without a limit. Returns how many were added.
    pub async fn queue(&self, limit: Option<i64>, series_id: Option<i64>) -> anyhow::Result<usize> {
        let mut tx = self.db.begin().await?;
        let books: Vec<i64> = sqlx::query_scalar(concat!(
            "SELECT b.id FROM books b
             LEFT JOIN book_series s ON s.id = b.series_id
             LEFT JOIN narrations n ON n.book_id = b.id
             WHERE ",
            comic!(),
            " AND (?1 IS NULL OR b.series_id = ?1)
               AND (n.book_id IS NULL OR n.state != 'waiting')
               AND (n.book_id IS NULL OR n.state != 'ready' OR NOT (",
            current!(),
            "))
             ORDER BY
               -- Tried again last: one that always fails doesn't hold up the others.
               n.state IS 'failed',
               n.state IS 'paused' DESC,
               COALESCE((SELECT MAX(d.last_read_at) FROM user_book_data d
                 JOIN books o ON o.id = d.book_id
                 WHERE o.id = b.id OR o.series_id = b.series_id), 0) DESC,
               s.title COLLATE NOCASE, b.series_id,
               EXISTS (SELECT 1 FROM user_book_data d WHERE d.book_id = b.id AND d.read),
               b.number IS NULL, b.number, b.path
             LIMIT ?2"
        ))
        .bind(series_id)
        .bind(limit.map_or(-1, |l| l.max(0)))
        .fetch_all(&mut *tx)
        .await?;
        for id in &books {
            sqlx::query(
                "INSERT INTO narrations (book_id, size_bytes, modified_at, state, position, updated_at)
                 SELECT id, size_bytes, modified_at, 'waiting',
                   (SELECT COALESCE(MAX(position), 0) + 1 FROM narrations), ?2
                 FROM books WHERE id = ?1
                 ON CONFLICT (book_id) DO UPDATE SET state = 'waiting', error = NULL,
                   position = excluded.position, updated_at = excluded.updated_at",
            )
            .bind(id)
            .bind(now())
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        // Even when nothing was added: whoever asks again wants a waiting narrator retried.
        self.wake.notify_one();
        Ok(books.len())
    }

    /// Empties the queue. The book being made stops at the pages it is on, and goes on
    /// from there when asked for again.
    pub async fn stop(&self) -> anyhow::Result<()> {
        sqlx::query("DELETE FROM narrations WHERE state = 'waiting' AND pages_done = 0")
            .execute(&self.db)
            .await?;
        sqlx::query("UPDATE narrations SET state = 'paused' WHERE state = 'waiting'")
            .execute(&self.db)
            .await?;
        self.wake.notify_one();
        Ok(())
    }

    pub async fn counts(&self) -> sqlx::Result<Counts> {
        sqlx::query_as(concat!(
            "SELECT COUNT(*) AS books,
               COALESCE(SUM(n.state IS 'ready' AND ",
            current!(),
            "), 0) AS ready,
               COALESCE(SUM(n.state IS 'failed'), 0) AS failed,
               COALESCE(SUM(n.state IS 'waiting'), 0) AS waiting
             FROM books b LEFT JOIN narrations n ON n.book_id = b.id WHERE ",
            comic!()
        ))
        .fetch_one(&self.db)
        .await
    }

    pub async fn series(&self) -> sqlx::Result<Vec<NarrationSeries>> {
        sqlx::query_as(concat!(
            "SELECT s.id, s.title, COUNT(*) AS books,
               COALESCE(SUM(n.state IS 'ready' AND ",
            current!(),
            "), 0) AS ready
             FROM books b JOIN book_series s ON s.id = b.series_id
             LEFT JOIN narrations n ON n.book_id = b.id WHERE ",
            comic!(),
            " GROUP BY s.id ORDER BY s.title COLLATE NOCASE"
        ))
        .fetch_all(&self.db)
        .await
    }

    pub async fn in_progress(&self) -> sqlx::Result<Option<NarrationInProgress>> {
        let Some(id) = *self.current.lock().unwrap() else {
            return Ok(None);
        };
        sqlx::query_as(
            "SELECT b.id AS book_id, b.title, s.title AS series_title, b.number, n.pages_done,
               COALESCE(b.section_count, 0) AS pages
             FROM narrations n JOIN books b ON b.id = n.book_id
             LEFT JOIN book_series s ON s.id = b.series_id WHERE b.id = ?",
        )
        .bind(id)
        .fetch_optional(&self.db)
        .await
    }

    /// Asks the narrator how it is.
    pub async fn problem(&self) -> Option<NarratorProblem> {
        let url = self.url.as_ref()?;
        let answer = async {
            self.http
                .get(format!("{url}/health"))
                .timeout(Duration::from_secs(3))
                .send()
                .await?
                .error_for_status()?
                .json::<Health>()
                .await
        }
        .await;
        match answer {
            Ok(health) => health.problem,
            Err(_) => Some(NarratorProblem::Unreachable),
        }
    }

    // ---- Read by the readers --------------------------------------------------------------

    /// How far a book is read aloud, from the file it has now: (pages, bytes of MP3, whole).
    pub async fn done(&self, book_id: i64) -> sqlx::Result<Option<(i64, i64, bool)>> {
        sqlx::query_as(concat!(
            "SELECT n.pages_done, n.audio_bytes, n.state = 'ready'
             FROM narrations n JOIN books b ON b.id = n.book_id
             WHERE n.book_id = ? AND n.pages_done > 0 AND ",
            current!()
        ))
        .bind(book_id)
        .fetch_optional(&self.db)
        .await
    }

    /// The pages done, from the first.
    pub async fn pages(&self, book_id: i64) -> anyhow::Result<Vec<NarratedPage>> {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT content_json FROM narration_pages WHERE book_id = ? ORDER BY page",
        )
        .bind(book_id)
        .fetch_all(&self.db)
        .await?;
        rows.iter()
            .map(|json| Ok(serde_json::from_str(json)?))
            .collect()
    }

    // ---- The work -------------------------------------------------------------------------

    pub fn spawn(self: Arc<Self>) {
        if self.url.is_none() {
            return;
        }
        tokio::spawn(async move {
            if let Err(err) = self.clean().await {
                tracing::warn!(error = %err, "narration cleanup failed");
            }
            loop {
                match self.next().await {
                    Ok(Some(job)) => {
                        let id = job.book_id;
                        *self.current.lock().unwrap() = Some(id);
                        let result = self.narrate(job).await;
                        *self.current.lock().unwrap() = None;
                        if let Err(err) = result {
                            let error = format!("{err:#}");
                            tracing::warn!(book_id = id, error, "narration failed");
                            if let Err(err) = self.fail(id, &error).await {
                                tracing::error!(error = %err, "narration state not saved");
                                tokio::time::sleep(RETRY).await;
                            }
                        }
                    }
                    Ok(None) => self.wake.notified().await,
                    Err(err) => {
                        tracing::error!(error = %err, "narration queue not readable");
                        tokio::time::sleep(RETRY).await;
                    }
                }
            }
        });
    }

    /// Files of books that are gone.
    async fn clean(&self) -> anyhow::Result<()> {
        let known: std::collections::HashSet<i64> =
            sqlx::query_scalar("SELECT book_id FROM narrations")
                .fetch_all(&self.db)
                .await?
                .into_iter()
                .collect();
        let Ok(mut entries) = tokio::fs::read_dir(&self.root).await else {
            return Ok(());
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let id: Option<i64> = entry
                .file_name()
                .to_str()
                .and_then(|n| n.strip_suffix(".mp3")?.parse().ok());
            if id.is_some_and(|id| !known.contains(&id)) {
                let _ = tokio::fs::remove_file(entry.path()).await;
            }
        }
        Ok(())
    }

    async fn next(&self) -> sqlx::Result<Option<Job>> {
        sqlx::query_as(concat!(
            "SELECT b.id AS book_id, b.path, b.section_count AS pages, b.language,
               -- A reader's choice, when one was made, knows better than the file.
               COALESCE(
                 CASE WHEN b.series_id IS NULL
                   THEN (SELECT d.right_to_left FROM user_book_data d
                         WHERE d.book_id = b.id AND d.right_to_left IS NOT NULL LIMIT 1)
                   ELSE (SELECT d.right_to_left FROM user_book_series_data d
                         WHERE d.series_id = b.series_id LIMIT 1) END,
                 b.right_to_left) AS right_to_left,
               b.size_bytes, b.modified_at, (",
            current!(),
            ") AS current, n.pages_done, n.audio_bytes
             FROM narrations n JOIN books b ON b.id = n.book_id
             WHERE n.state = 'waiting' AND ",
            comic!(),
            " ORDER BY n.position LIMIT 1"
        ))
        .fetch_optional(&self.db)
        .await
    }

    async fn fail(&self, book_id: i64, error: &str) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE narrations SET state = 'failed', error = ?, updated_at = ? WHERE book_id = ?",
        )
        .bind(error)
        .bind(now())
        .bind(book_id)
        .execute(&self.db)
        .await?;
        Ok(())
    }

    /// Makes a book, from where it was. Returns early when it is no longer wanted.
    async fn narrate(&self, job: Job) -> anyhow::Result<()> {
        tokio::fs::create_dir_all(&self.root).await?;
        let (file, id) = (self.file(job.book_id), job.book_id);
        let length = tokio::fs::metadata(&file)
            .await
            .map_or(0, |m| m.len() as i64);
        let (mut done, mut bytes) = (job.pages_done, job.audio_bytes);
        if !job.current || length < bytes {
            (done, bytes) = (0, 0);
            self.start_over(&job).await?;
        }
        let language = job.language.as_deref().unwrap_or(&self.default_language);
        let language = language.split(['-', '_']).next().unwrap_or("fr");
        let language = language.to_lowercase();
        let mut failures = 0;
        while done < job.pages {
            if !self.wanted(&job).await? {
                return Ok(());
            }
            let upto = (done + PAGES_AT_ONCE).min(job.pages);
            let pages = match self.ask(&job, &language, done..upto).await {
                Ok(Asked::Pages(pages)) => pages,
                Ok(Asked::NotNow(problem)) => {
                    tracing::info!(book_id = id, ?problem, "narrator not available, waiting");
                    self.pause(RETRY).await;
                    continue;
                }
                Err(err) => {
                    failures += 1;
                    if failures == ATTEMPTS {
                        return Err(err.context(format!("pages {} to {upto}", done + 1)));
                    }
                    tracing::warn!(book_id = id, error = %format!("{err:#}"), "narrator failed, again");
                    self.pause(Duration::from_secs(1)).await;
                    continue;
                }
            };
            failures = 0;
            let (contents, sound) = lay_out(pages, bytes)?;
            let (path, at) = (file.clone(), bytes);
            bytes += sound.len() as i64;
            tokio::task::spawn_blocking(move || append(&path, at, &sound)).await??;
            self.save(id, done, &contents, bytes, upto == job.pages)
                .await?;
            done = upto;
        }
        tracing::info!(book_id = id, pages = done, "comic read aloud");
        Ok(())
    }

    /// Waits, or less when an administrator does something.
    async fn pause(&self, time: Duration) {
        let _ = tokio::time::timeout(time, self.wake.notified()).await;
    }

    async fn start_over(&self, job: &Job) -> sqlx::Result<()> {
        let mut tx = self.db.begin().await?;
        sqlx::query("DELETE FROM narration_pages WHERE book_id = ?")
            .bind(job.book_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE narrations SET pages_done = 0, audio_bytes = 0, size_bytes = ?, modified_at = ?
             WHERE book_id = ?",
        )
        .bind(job.size_bytes)
        .bind(job.modified_at)
        .bind(job.book_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await
    }

    /// Still in the queue, and its file still the same.
    async fn wanted(&self, job: &Job) -> sqlx::Result<bool> {
        sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM narrations n JOIN books b ON b.id = n.book_id
             WHERE n.book_id = ? AND n.state = 'waiting' AND b.missing_since IS NULL
               AND b.size_bytes = ? AND b.modified_at = ?)",
        )
        .bind(job.book_id)
        .bind(job.size_bytes)
        .bind(job.modified_at)
        .fetch_one(&self.db)
        .await
    }

    async fn save(
        &self,
        book_id: i64,
        first: i64,
        pages: &[NarratedPage],
        bytes: i64,
        whole: bool,
    ) -> anyhow::Result<()> {
        let mut tx = self.db.begin().await?;
        // First: nothing to add to when the book went away meanwhile.
        let kept = sqlx::query(
            "UPDATE narrations SET pages_done = ?, audio_bytes = ?, updated_at = ?,
               state = CASE WHEN ? THEN 'ready' ELSE state END
             WHERE book_id = ?",
        )
        .bind(first + pages.len() as i64)
        .bind(bytes)
        .bind(now())
        .bind(whole)
        .bind(book_id)
        .execute(&mut *tx)
        .await?;
        if kept.rows_affected() == 0 {
            return Ok(());
        }
        for (page, content) in (first..).zip(pages) {
            sqlx::query(
                "INSERT OR REPLACE INTO narration_pages (book_id, page, content_json)
                 VALUES (?, ?, ?)",
            )
            .bind(book_id)
            .bind(page)
            .bind(serde_json::to_string(content)?)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    async fn ask(
        &self,
        job: &Job,
        language: &str,
        pages: std::ops::Range<i64>,
    ) -> anyhow::Result<Asked> {
        let (file, wanted) = (self.media_dir.join(&job.path), pages.clone());
        let pictures: Vec<String> = tokio::task::spawn_blocking(move || {
            wanted
                .map(|n| {
                    let page = book_files::comic_page(&file, n as usize)?;
                    Ok(page.map_or_else(String::new, |(_, bytes)| STANDARD.encode(bytes)))
                })
                .collect::<anyhow::Result<_>>()
        })
        .await??;
        let url = self.url.as_deref().unwrap_or_default();
        let sent = self
            .http
            .post(format!("{url}/pages"))
            .json(&serde_json::json!({
                "language": language,
                "right_to_left": job.right_to_left,
                "pages": pictures,
            }))
            .send()
            .await;
        let response = match sent {
            Ok(response) => response,
            // Restarting, not deployed yet: these pages have nothing to do with it.
            Err(err) if err.is_connect() => {
                return Ok(Asked::NotNow(NarratorProblem::Unreachable));
            }
            Err(err) => return Err(err.into()),
        };
        if response.status() == reqwest::StatusCode::SERVICE_UNAVAILABLE {
            let health: Health = response.json().await?;
            return Ok(Asked::NotNow(
                health.problem.unwrap_or(NarratorProblem::Unreachable),
            ));
        }
        if !response.status().is_success() {
            let (status, body) = (response.status(), response.text().await?);
            anyhow::bail!("{status}: {}", body.chars().take(300).collect::<String>());
        }
        let answer: Answer = response.json().await?;
        anyhow::ensure!(
            answer.pages.len() as i64 == pages.end - pages.start,
            "the narrator answered {} pages",
            answer.pages.len()
        );
        Ok(Asked::Pages(answer.pages))
    }
}

/// Puts the lines' sounds end to end, from byte `at` of the book's MP3.
fn lay_out(pages: Vec<AnswerPage>, mut at: i64) -> anyhow::Result<(Vec<NarratedPage>, Vec<u8>)> {
    let mut sound = Vec::new();
    let mut out = Vec::new();
    for page in pages {
        let mut lines = Vec::new();
        for line in page.lines {
            let mp3 = STANDARD.decode(&line.mp3)?;
            let end = at + mp3.len() as i64;
            sound.extend(mp3);
            lines.push(NarratedLine {
                panel: line.panel.filter(|p| *p < page.panels.len()),
                area: line.area,
                text: line.text,
                start: at,
                end,
            });
            at = end;
        }
        out.push(NarratedPage {
            panels: page.panels,
            lines,
        });
    }
    Ok((out, sound))
}

/// Writes at `at`, cutting what a crash may have left past it.
fn append(path: &Path, at: i64, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(path)?;
    file.set_len(at as u64)?;
    file.seek(SeekFrom::End(0))?;
    file.write_all(bytes)?;
    // On the disk before the database says so.
    file.sync_data()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_follow_each_other_in_the_file() {
        let line = |mp3: &[u8], panel| AnswerLine {
            panel,
            area: [0.0; 4],
            text: "a".into(),
            mp3: STANDARD.encode(mp3),
        };
        let pages = vec![
            AnswerPage {
                panels: vec![[0.0, 0.0, 1.0, 0.5]],
                lines: vec![line(b"abc", Some(0)), line(b"de", Some(4))],
            },
            AnswerPage {
                panels: vec![],
                lines: vec![line(b"f", None)],
            },
        ];
        let (pages, sound) = lay_out(pages, 10).unwrap();
        assert_eq!(sound, b"abcdef");
        let places: Vec<_> = pages
            .iter()
            .flat_map(|p| &p.lines)
            .map(|l| (l.start, l.end, l.panel))
            .collect();
        // A panel that doesn't exist is none.
        assert_eq!(places, [(10, 13, Some(0)), (13, 15, None), (15, 16, None)]);
    }

    #[test]
    fn what_a_crash_left_is_cut() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("1.mp3");
        append(&path, 0, b"abc").unwrap();
        append(&path, 3, b"lost").unwrap();
        append(&path, 3, b"de").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"abcde");
    }
}
