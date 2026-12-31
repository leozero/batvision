//! Comics panel by panel (D136): the panel finder, a service of its own with the graphics
//! card, finds the panels of a few pages at a time; this queue sends it the books an
//! administrator asks for and keeps the result. The queue and the pages done are in the
//! database: a restart goes on where it was.

use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use tokio::sync::Notify;
use utoipa::ToSchema;

use super::book_files;
use crate::db::{Db, now};

/// Pages sent at once.
const PAGES_AT_ONCE: i64 = 4;
/// Longest a few pages may take, the model's loading included.
const TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Before asking again a finder that can't answer now.
const RETRY: Duration = Duration::from_secs(30);
/// Failures in a row on the same pages before the book is given up.
const ATTEMPTS: u32 = 3;

/// SQL condition: `b` (a `books` row) is a comic whose panels can be found.
macro_rules! comic {
    () => {
        "b.format = 'cbz' AND b.missing_since IS NULL AND b.error IS NULL
         AND b.section_count > 0"
    };
}

/// SQL condition: `n` (a `book_panels` row) was made from the file `b` has now.
macro_rules! current {
    () => {
        "n.size_bytes = b.size_bytes AND n.modified_at = b.modified_at"
    };
}

/// [left, top, width, height], each from 0 to 1 of the page.
pub type Area = [f64; 4];

/// What keeps the finder from working.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PanelsProblem {
    /// It doesn't answer.
    Unreachable,
    /// Something else fills the graphics card's memory.
    GpuBusy,
}

// ---- The finder's answers -----------------------------------------------------------------

#[derive(Deserialize)]
struct Answer {
    /// The panels of each page.
    pages: Vec<Vec<Area>>,
}

#[derive(Deserialize)]
struct Health {
    problem: Option<PanelsProblem>,
}

enum Asked {
    Pages(Vec<Vec<Area>>),
    /// Later, nothing is wrong with these pages.
    NotNow(PanelsProblem),
}

// ---- Counts -------------------------------------------------------------------------------

/// How the comics of a series stand, or those without one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, sqlx::FromRow, ToSchema)]
pub struct PanelsSeries {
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

/// The book being gone through.
#[derive(Debug, Clone, PartialEq, Serialize, sqlx::FromRow, ToSchema)]
pub struct PanelsInProgress {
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
    right_to_left: bool,
    size_bytes: i64,
    modified_at: i64,
    /// What is done was made from this very file.
    current: bool,
    pages_done: i64,
}

pub struct PanelFinder {
    db: Db,
    media_dir: PathBuf,
    http: reqwest::Client,
    /// The finder's address; without it nothing can be asked for.
    url: Option<String>,
    current: Mutex<Option<i64>>,
    wake: Notify,
}

impl PanelFinder {
    pub fn new(db: Db, media_dir: PathBuf, url: Option<&str>) -> Self {
        Self {
            db,
            media_dir,
            http: reqwest::Client::builder()
                .timeout(TIMEOUT)
                .build()
                .expect("HTTP client"),
            url: url.map(|u| u.trim_end_matches('/').to_owned()),
            current: Mutex::default(),
            wake: Notify::new(),
        }
    }

    pub fn available(&self) -> bool {
        self.url.is_some()
    }

    // ---- Asked by administrators ----------------------------------------------------------

    /// Queues up to `limit` comics not prepared yet, of one series or of all: those
    /// already begun, then the series read last, their unread volumes first. All of them
    /// without a limit. Returns how many were added.
    pub async fn queue(&self, limit: Option<i64>, series_id: Option<i64>) -> anyhow::Result<usize> {
        let mut tx = self.db.begin().await?;
        let books: Vec<i64> = sqlx::query_scalar(concat!(
            "SELECT b.id FROM books b
             LEFT JOIN book_series s ON s.id = b.series_id
             LEFT JOIN book_panels n ON n.book_id = b.id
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
                "INSERT INTO book_panels (book_id, size_bytes, modified_at, state, position, updated_at)
                 SELECT id, size_bytes, modified_at, 'waiting',
                   (SELECT COALESCE(MAX(position), 0) + 1 FROM book_panels), ?2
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
        // Even when nothing was added: whoever asks again wants a waiting finder retried.
        self.wake.notify_one();
        Ok(books.len())
    }

    /// Empties the queue. The book in progress stops at the pages it is on, and goes on
    /// from there when asked for again.
    pub async fn stop(&self) -> anyhow::Result<()> {
        sqlx::query("DELETE FROM book_panels WHERE state = 'waiting' AND pages_done = 0")
            .execute(&self.db)
            .await?;
        sqlx::query("UPDATE book_panels SET state = 'paused' WHERE state = 'waiting'")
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
             FROM books b LEFT JOIN book_panels n ON n.book_id = b.id WHERE ",
            comic!()
        ))
        .fetch_one(&self.db)
        .await
    }

    pub async fn series(&self) -> sqlx::Result<Vec<PanelsSeries>> {
        sqlx::query_as(concat!(
            "SELECT s.id, s.title, COUNT(*) AS books,
               COALESCE(SUM(n.state IS 'ready' AND ",
            current!(),
            "), 0) AS ready
             FROM books b JOIN book_series s ON s.id = b.series_id
             LEFT JOIN book_panels n ON n.book_id = b.id WHERE ",
            comic!(),
            " GROUP BY s.id ORDER BY s.title COLLATE NOCASE"
        ))
        .fetch_all(&self.db)
        .await
    }

    pub async fn in_progress(&self) -> sqlx::Result<Option<PanelsInProgress>> {
        let Some(id) = *self.current.lock().unwrap() else {
            return Ok(None);
        };
        sqlx::query_as(
            "SELECT b.id AS book_id, b.title, s.title AS series_title, b.number, n.pages_done,
               COALESCE(b.section_count, 0) AS pages
             FROM book_panels n JOIN books b ON b.id = n.book_id
             LEFT JOIN book_series s ON s.id = b.series_id WHERE b.id = ?",
        )
        .bind(id)
        .fetch_optional(&self.db)
        .await
    }

    /// Asks the finder how it is.
    pub async fn problem(&self) -> Option<PanelsProblem> {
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
            Err(_) => Some(PanelsProblem::Unreachable),
        }
    }

    // ---- Read by the readers --------------------------------------------------------------

    /// How many pages of a book are done, for the file it has now.
    pub async fn done(&self, book_id: i64) -> sqlx::Result<i64> {
        let done: Option<i64> = sqlx::query_scalar(concat!(
            "SELECT n.pages_done FROM book_panels n JOIN books b ON b.id = n.book_id
             WHERE n.book_id = ? AND ",
            current!()
        ))
        .bind(book_id)
        .fetch_optional(&self.db)
        .await?;
        Ok(done.unwrap_or(0))
    }

    /// The panels of the pages done, from the first.
    pub async fn pages(&self, book_id: i64) -> anyhow::Result<Vec<Vec<Area>>> {
        let rows: Vec<String> = sqlx::query_scalar(
            "SELECT panels_json FROM panel_pages WHERE book_id = ? ORDER BY page",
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
            loop {
                match self.next().await {
                    Ok(Some(job)) => {
                        let id = job.book_id;
                        *self.current.lock().unwrap() = Some(id);
                        let result = self.go_through(job).await;
                        *self.current.lock().unwrap() = None;
                        if let Err(err) = result {
                            let error = format!("{err:#}");
                            tracing::warn!(book_id = id, error, "finding panels failed");
                            if let Err(err) = self.fail(id, &error).await {
                                tracing::error!(error = %err, "panels state not saved");
                                tokio::time::sleep(RETRY).await;
                            }
                        }
                    }
                    Ok(None) => self.wake.notified().await,
                    Err(err) => {
                        tracing::error!(error = %err, "panels queue not readable");
                        tokio::time::sleep(RETRY).await;
                    }
                }
            }
        });
    }

    async fn next(&self) -> sqlx::Result<Option<Job>> {
        sqlx::query_as(concat!(
            "SELECT b.id AS book_id, b.path, b.section_count AS pages,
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
            ") AS current, n.pages_done
             FROM book_panels n JOIN books b ON b.id = n.book_id
             WHERE n.state = 'waiting' AND ",
            comic!(),
            " ORDER BY n.position LIMIT 1"
        ))
        .fetch_optional(&self.db)
        .await
    }

    async fn fail(&self, book_id: i64, error: &str) -> sqlx::Result<()> {
        sqlx::query(
            "UPDATE book_panels SET state = 'failed', error = ?, updated_at = ? WHERE book_id = ?",
        )
        .bind(error)
        .bind(now())
        .bind(book_id)
        .execute(&self.db)
        .await?;
        Ok(())
    }

    /// Finds the panels of a book, from where it was. Returns early when it is no longer
    /// wanted.
    async fn go_through(&self, job: Job) -> anyhow::Result<()> {
        let id = job.book_id;
        let mut done = job.pages_done;
        if !job.current {
            done = 0;
            self.start_over(&job).await?;
        }
        let mut failures = 0;
        while done < job.pages {
            if !self.wanted(&job).await? {
                return Ok(());
            }
            let upto = (done + PAGES_AT_ONCE).min(job.pages);
            let pages = match self.ask(&job, done..upto).await {
                Ok(Asked::Pages(pages)) => pages,
                Ok(Asked::NotNow(problem)) => {
                    tracing::info!(
                        book_id = id,
                        ?problem,
                        "panel finder not available, waiting"
                    );
                    self.pause(RETRY).await;
                    continue;
                }
                Err(err) => {
                    failures += 1;
                    if failures == ATTEMPTS {
                        return Err(err.context(format!("pages {} to {upto}", done + 1)));
                    }
                    tracing::warn!(book_id = id, error = %format!("{err:#}"), "panel finder failed, again");
                    self.pause(Duration::from_secs(1)).await;
                    continue;
                }
            };
            failures = 0;
            self.save(id, done, &pages, upto == job.pages).await?;
            done = upto;
        }
        tracing::info!(book_id = id, pages = done, "comic's panels found");
        Ok(())
    }

    /// Waits, or less when an administrator does something.
    async fn pause(&self, time: Duration) {
        let _ = tokio::time::timeout(time, self.wake.notified()).await;
    }

    async fn start_over(&self, job: &Job) -> sqlx::Result<()> {
        let mut tx = self.db.begin().await?;
        sqlx::query("DELETE FROM panel_pages WHERE book_id = ?")
            .bind(job.book_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "UPDATE book_panels SET pages_done = 0, size_bytes = ?, modified_at = ?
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
            "SELECT EXISTS (SELECT 1 FROM book_panels n JOIN books b ON b.id = n.book_id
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
        pages: &[Vec<Area>],
        whole: bool,
    ) -> anyhow::Result<()> {
        let mut tx = self.db.begin().await?;
        // First: nothing to add to when the book went away meanwhile.
        let kept = sqlx::query(
            "UPDATE book_panels SET pages_done = ?, updated_at = ?,
               state = CASE WHEN ? THEN 'ready' ELSE state END
             WHERE book_id = ?",
        )
        .bind(first + pages.len() as i64)
        .bind(now())
        .bind(whole)
        .bind(book_id)
        .execute(&mut *tx)
        .await?;
        if kept.rows_affected() == 0 {
            return Ok(());
        }
        for (page, panels) in (first..).zip(pages) {
            sqlx::query(
                "INSERT OR REPLACE INTO panel_pages (book_id, page, panels_json)
                 VALUES (?, ?, ?)",
            )
            .bind(book_id)
            .bind(page)
            .bind(serde_json::to_string(panels)?)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    async fn ask(&self, job: &Job, pages: std::ops::Range<i64>) -> anyhow::Result<Asked> {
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
                "right_to_left": job.right_to_left,
                "pages": pictures,
            }))
            .send()
            .await;
        let response = match sent {
            Ok(response) => response,
            // Restarting, not deployed yet: these pages have nothing to do with it.
            Err(err) if err.is_connect() => {
                return Ok(Asked::NotNow(PanelsProblem::Unreachable));
            }
            Err(err) => return Err(err.into()),
        };
        if response.status() == reqwest::StatusCode::SERVICE_UNAVAILABLE {
            let health: Health = response.json().await?;
            return Ok(Asked::NotNow(
                health.problem.unwrap_or(PanelsProblem::Unreachable),
            ));
        }
        if !response.status().is_success() {
            let (status, body) = (response.status(), response.text().await?);
            anyhow::bail!("{status}: {}", body.chars().take(300).collect::<String>());
        }
        let answer: Answer = response.json().await?;
        anyhow::ensure!(
            answer.pages.len() as i64 == pages.end - pages.start,
            "the panel finder answered {} pages",
            answer.pages.len()
        );
        Ok(Asked::Pages(answer.pages))
    }
}
