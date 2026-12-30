//! Book libraries (D130): what the scan found goes to the database, and what a reader
//! sees of it, with their progress.

use std::{
    cmp::Ordering,
    collections::HashMap,
    path::{Path, PathBuf},
};

use serde::Serialize;
use utoipa::ToSchema;

use super::{
    book_files::{self, ANALYSIS_VERSION, BookFacts},
    book_names::{self, BookFormat, natural_cmp},
    scanner::{ScanReport, Walk, path_str, under_any, unreadable_json},
};
use crate::{
    db::{Db, now},
    userdata::OfflineProgress,
};

// ---- Scan -----------------------------------------------------------------------------

pub(super) async fn sync_books(
    db: &Db,
    library_id: i64,
    walked: &Walk,
    library_path: &Path,
    report: &mut ScanReport,
) -> anyhow::Result<()> {
    let unreadable = unreadable_json(library_path, &walked.unreadable)?;
    let now = now();
    let mut seen_series = Vec::new();
    let mut seen_books = Vec::new();
    for group in book_names::detect_books(walked.files.keys().cloned()) {
        let series_id: Option<i64> = match &group.series {
            None => None,
            Some((folder, title)) => {
                let id = sqlx::query_scalar(
                    "INSERT INTO book_series (library_id, source_path, title, added_at)
                     VALUES (?, ?, ?, ?)
                     ON CONFLICT (source_path) DO UPDATE SET library_id = excluded.library_id,
                       title = excluded.title, missing_since = NULL
                     RETURNING id",
                )
                .bind(library_id)
                .bind(path_str(&library_path.join(folder)))
                .bind(title)
                .bind(now)
                .fetch_one(db)
                .await?;
                seen_series.push(id);
                Some(id)
            }
        };
        for book in &group.books {
            let file = &walked.files[&book.file];
            // A changed size or date means a new file: it is read again.
            let id: i64 = sqlx::query_scalar(
                "INSERT INTO books (library_id, series_id, path, format, title, number,
                   size_bytes, modified_at, added_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (path) DO UPDATE SET
                   library_id = excluded.library_id,
                   series_id = excluded.series_id,
                   missing_since = NULL,
                   analysis = CASE WHEN books.size_bytes != excluded.size_bytes
                       OR books.modified_at != excluded.modified_at THEN 0 ELSE books.analysis END,
                   size_bytes = excluded.size_bytes,
                   modified_at = excluded.modified_at
                 RETURNING id",
            )
            .bind(library_id)
            .bind(series_id)
            .bind(path_str(&library_path.join(&book.file)))
            .bind(book.format.as_str())
            .bind(&book.title)
            .bind(book.number)
            .bind(file.size as i64)
            .bind(file.modified)
            .bind(now)
            .fetch_one(db)
            .await?;
            seen_books.push(id);
        }
    }
    report.books = seen_books.len();

    let missing = sqlx::query(concat!(
        "UPDATE books SET missing_since = ?1 WHERE library_id = ?2 AND missing_since IS NULL
         AND id NOT IN (SELECT value FROM json_each(?3))
         AND NOT ",
        under_any!("books.path", "?4"),
    ))
    .bind(now)
    .bind(library_id)
    .bind(serde_json::to_string(&seen_books)?)
    .bind(&unreadable)
    .execute(db)
    .await?;
    report.newly_missing += missing.rows_affected();
    sqlx::query(
        "UPDATE book_series SET missing_since = ?1 WHERE library_id = ?2 AND missing_since IS NULL
         AND id NOT IN (SELECT value FROM json_each(?3))
         AND NOT EXISTS (SELECT 1 FROM books b
                         WHERE b.series_id = book_series.id AND b.missing_since IS NULL)",
    )
    .bind(now)
    .bind(library_id)
    .bind(serde_json::to_string(&seen_series)?)
    .execute(db)
    .await?;
    Ok(())
}

/// Reads the books that are new, changed, or were read by an older version of the code.
pub(super) async fn analyze_new_books(
    db: &Db,
    media_dir: &Path,
    library_id: i64,
    report: &mut ScanReport,
) -> anyhow::Result<()> {
    let pending: Vec<i64> = sqlx::query_scalar(
        "SELECT id FROM books WHERE library_id = ? AND analysis < ? AND missing_since IS NULL",
    )
    .bind(library_id)
    .bind(ANALYSIS_VERSION)
    .fetch_all(db)
    .await?;
    // One at a time: the pages of a book follow each other on the disk.
    for id in pending {
        if analyze_book(db, media_dir, id).await? {
            report.files_probed += 1;
        } else {
            report.probe_errors += 1;
        }
    }
    Ok(())
}

/// What `books.error` holds for a book with DRM; anything else is a damaged file.
const PROTECTED: &str = "protected by DRM";

/// Reads one book and stores what it says. Returns whether it could be read.
pub async fn analyze_book(db: &Db, media_dir: &Path, id: i64) -> anyhow::Result<bool> {
    let (path, format): (String, String) =
        sqlx::query_as("SELECT path, format FROM books WHERE id = ?")
            .bind(id)
            .fetch_one(db)
            .await?;
    let format = parse_format(&format);
    let (file, relative) = (media_dir.join(&path), path.clone());
    let result =
        tokio::task::spawn_blocking(move || book_files::analyze(&file, &relative, format)).await?;
    let (facts, error) = match result {
        Ok(facts) => (facts, None),
        Err(err) => {
            tracing::warn!(path, error = %format!("{err:#}"), "book not readable");
            (BookFacts::default(), Some(format!("{err:#}")))
        }
    };
    let stem = Path::new(&path)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(&path);
    let (title, number) = book_names::parse_book_name(stem, format);
    sqlx::query(
        "UPDATE books SET title = ?, subtitle = ?, number = ?, author = ?, summary = ?,
           language = ?, year = ?, right_to_left = ?, section_count = ?, sections_json = ?,
           error = ?, analysis = ? WHERE id = ?",
    )
    .bind(facts.title.unwrap_or(title))
    .bind(facts.subtitle)
    .bind(facts.number.or(number))
    .bind(facts.author)
    .bind(facts.summary)
    .bind(facts.language)
    .bind(facts.year)
    .bind(facts.right_to_left)
    .bind(error.is_none().then_some(facts.section_count as i64))
    .bind(error.is_none().then_some(facts.sections_json))
    .bind(&error)
    .bind(ANALYSIS_VERSION)
    .bind(id)
    .execute(db)
    .await?;
    Ok(error.is_none())
}

fn parse_format(format: &str) -> BookFormat {
    match format {
        "epub" => BookFormat::Epub,
        _ => BookFormat::Cbz,
    }
}

// ---- What a reader sees ----------------------------------------------------------------

/// A book with one reader's progress in it.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct Book {
    pub id: i64,
    pub library_id: i64,
    pub series_id: Option<i64>,
    pub series_title: Option<String>,
    pub path: String,
    format: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub number: Option<f64>,
    pub author: Option<String>,
    pub year: Option<i64>,
    pub language: Option<String>,
    /// The reader's choice for the series or the book, else what the file says.
    pub right_to_left: bool,
    pub section_count: Option<i64>,
    pub analysis: i64,
    pub error: Option<String>,
    pub size_bytes: i64,
    pub modified_at: i64,
    pub added_at: i64,
    pub section: i64,
    pub section_progress: f64,
    pub progress: f64,
    pub read: bool,
    pub last_read_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum BookProblem {
    /// Protected by DRM.
    Protected,
    /// Damaged, or not what its extension says.
    Unreadable,
}

impl Book {
    pub fn format(&self) -> BookFormat {
        parse_format(&self.format)
    }

    pub fn file(&self, media_dir: &Path) -> PathBuf {
        media_dir.join(&self.path)
    }

    pub fn problem(&self) -> Option<BookProblem> {
        self.error.as_deref().map(|error| match error {
            PROTECTED => BookProblem::Protected,
            _ => BookProblem::Unreadable,
        })
    }
}

/// The order of a series: by number, unnumbered books last, then by file name.
fn series_order(a: &Book, b: &Book) -> Ordering {
    match (a.number, b.number) {
        (Some(x), Some(y)) => x.total_cmp(&y),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
    .then_with(|| natural_cmp(&a.path, &b.path))
}

/// The books there are, as `user_id` sees them: all of them, one, or a series', the
/// latter in reading order.
pub async fn load(
    db: &Db,
    user_id: i64,
    book_id: Option<i64>,
    series_id: Option<i64>,
) -> sqlx::Result<Vec<Book>> {
    let mut books: Vec<Book> = sqlx::query_as(
        "SELECT b.id, b.library_id, b.series_id, s.title AS series_title, b.path, b.format,
           b.title, b.subtitle, b.number, b.author, b.year, b.language,
           COALESCE(CASE WHEN b.series_id IS NULL THEN u.right_to_left ELSE us.right_to_left END,
             b.right_to_left) AS right_to_left,
           b.section_count, b.analysis, b.error, b.size_bytes, b.modified_at, b.added_at,
           COALESCE(u.section, 0) AS section,
           COALESCE(u.section_progress, 0.0) AS section_progress,
           COALESCE(u.progress, 0.0) AS progress,
           COALESCE(u.read, 0) AS read, u.last_read_at
         FROM books b
         LEFT JOIN book_series s ON s.id = b.series_id
         LEFT JOIN user_book_data u ON u.book_id = b.id AND u.user_id = ?1
         LEFT JOIN user_book_series_data us ON us.series_id = b.series_id AND us.user_id = ?1
         WHERE b.missing_since IS NULL AND (?2 IS NULL OR b.id = ?2)
           AND (?3 IS NULL OR b.series_id = ?3)",
    )
    .bind(user_id)
    .bind(book_id)
    .bind(series_id)
    .fetch_all(db)
    .await?;
    books.sort_by(series_order);
    Ok(books)
}

/// What to go on reading, most recent first: the books in progress, and the next volume
/// of the series whose last one read is finished.
pub fn continue_reading(books: &[Book]) -> Vec<&Book> {
    let mut picks: Vec<&Book> = books.iter().filter(|b| b.progress > 0.0).collect();
    let mut series: HashMap<i64, Vec<&Book>> = HashMap::new();
    for book in books {
        if let Some(id) = book.series_id {
            series.entry(id).or_default().push(book);
        }
    }
    let mut when: HashMap<i64, i64> = picks
        .iter()
        .map(|b| (b.id, b.last_read_at.unwrap_or_default()))
        .collect();
    for volumes in series.values() {
        if volumes.iter().any(|b| b.progress > 0.0) {
            continue;
        }
        // Several marked at once share a date: the last in reading order counts.
        let Some((at, last)) = volumes
            .iter()
            .enumerate()
            .filter(|(_, b)| b.read && b.last_read_at.is_some())
            .max_by_key(|(i, b)| (b.last_read_at, *i))
        else {
            continue;
        };
        if let Some(next) = volumes[at + 1..].iter().find(|b| !b.read) {
            when.insert(next.id, last.last_read_at.unwrap_or_default());
            picks.push(next);
        }
    }
    picks.sort_by_key(|b| (std::cmp::Reverse(when[&b.id]), b.id));
    picks
}

/// Where a reader is in a book.
#[derive(Debug, Clone, Copy)]
pub struct Place {
    pub section: usize,
    /// How far in the document, 0 to 1. Ignored for a CBZ.
    pub inside: f64,
    /// The last page of the book is on screen.
    pub finished: bool,
}

/// What a book is told apart by, on a device: its file, as it was last changed.
pub fn content_id(id: i64, modified_at: i64) -> String {
    format!("{id}-{modified_at}")
}

/// Pages or documents of a book, as stored; `None` until it's been read.
pub async fn sections(db: &Db, id: i64) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar("SELECT sections_json FROM books WHERE id = ?")
        .bind(id)
        .fetch_one(db)
        .await
}

/// Saves where a reader was in a book at `at`. Finishing it marks it read, and the next
/// time it opens at the start. Returns how far they are, and whether they've read it. An
/// error is a place the book doesn't have.
pub async fn save_place(
    db: &Db,
    user_id: i64,
    book: &Book,
    sections: &str,
    place: Place,
    at: i64,
) -> anyhow::Result<sqlx::Result<(f64, bool)>> {
    let inside = if place.inside.is_finite() {
        place.inside.clamp(0.0, 1.0)
    } else {
        0.0
    };
    let (progress, at_end) = progress_at(book.format(), sections, place.section, inside)?;
    let finished = place.finished || at_end;
    // Going back a few pages from the end doesn't put a finished book back in progress.
    let done = finished || (book.read && book.progress == 0.0 && progress > 0.9);
    let (section, inside, progress) = if done {
        (0, 0.0, 0.0)
    } else {
        (place.section as i64, inside, progress)
    };
    let read = book.read || finished;
    let saved = sqlx::query(
        "INSERT INTO user_book_data (user_id, book_id, section, section_progress, progress,
           read, last_read_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, book_id) DO UPDATE SET section = excluded.section,
           section_progress = excluded.section_progress, progress = excluded.progress,
           read = excluded.read, last_read_at = excluded.last_read_at",
    )
    .bind(user_id)
    .bind(book.id)
    .bind(section)
    .bind(inside)
    .bind(progress)
    .bind(read)
    .bind(at)
    .execute(db)
    .await;
    Ok(saved.map(|_| (progress, read)))
}

/// Applies a place kept on a device while it was offline (D132), unless the book was read
/// since. Returns whether it was: a book gone, or cut shorter meanwhile, changes nothing.
pub async fn apply_offline(
    db: &Db,
    user_id: i64,
    record: &OfflineProgress,
    at: i64,
) -> sqlx::Result<bool> {
    let Some(book) = load(db, user_id, Some(record.id), None).await?.pop() else {
        return Ok(false);
    };
    if book.last_read_at.is_some_and(|server_at| server_at > at) {
        return Ok(false);
    }
    let Some(sections) = sections(db, book.id).await? else {
        return Ok(false);
    };
    let place = Place {
        section: record.section,
        inside: record.section_progress,
        finished: record.played,
    };
    match save_place(db, user_id, &book, &sections, place, at).await {
        Ok(saved) => saved.map(|_| true),
        Err(_) => Ok(false),
    }
}

/// How far in the book a position is, 0 to 1, and whether that finishes it.
pub fn progress_at(
    format: BookFormat,
    sections_json: &str,
    section: usize,
    section_progress: f64,
) -> anyhow::Result<(f64, bool)> {
    match format {
        BookFormat::Cbz => {
            let count = serde_json::from_str::<Vec<[u64; 2]>>(sections_json)?.len();
            anyhow::ensure!(section < count, "no such page");
            Ok(((section + 1) as f64 / count as f64, section + 1 == count))
        }
        BookFormat::Epub => {
            let sizes: Vec<u64> = serde_json::from_str(sections_json)?;
            anyhow::ensure!(section < sizes.len(), "no such document");
            let total = sizes.iter().sum::<u64>() as f64;
            let before = sizes[..section].iter().sum::<u64>() as f64;
            let progress = (before + sizes[section] as f64 * section_progress) / total;
            // Few people read the last page of the credits.
            Ok((progress, progress >= 0.98))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn book(id: i64, series: Option<i64>, number: f64) -> Book {
        Book {
            id,
            library_id: 1,
            series_id: series,
            series_title: None,
            path: format!("{id}.cbz"),
            format: "cbz".into(),
            title: "Book".into(),
            subtitle: None,
            number: Some(number),
            author: None,
            year: None,
            language: None,
            right_to_left: false,
            section_count: Some(10),
            analysis: ANALYSIS_VERSION,
            error: None,
            size_bytes: 1,
            modified_at: 1,
            added_at: 1,
            section: 0,
            section_progress: 0.0,
            progress: 0.0,
            read: false,
            last_read_at: None,
        }
    }

    fn ids(books: &[Book]) -> Vec<i64> {
        continue_reading(books).iter().map(|b| b.id).collect()
    }

    #[test]
    fn the_next_volume_follows_the_last_one_read() {
        let mut books = vec![
            book(1, Some(1), 1.0),
            book(2, Some(1), 2.0),
            book(3, Some(1), 3.0),
            book(4, None, 1.0),
        ];
        assert!(ids(&books).is_empty(), "nothing started");
        books[0].read = true;
        books[0].last_read_at = Some(100);
        assert_eq!(ids(&books), [2]);
        books[3].progress = 0.5;
        books[3].last_read_at = Some(200);
        assert_eq!(ids(&books), [4, 2], "most recent first");
        books[2].progress = 0.1;
        books[2].last_read_at = Some(300);
        assert_eq!(
            ids(&books),
            [3, 4],
            "one book per series: the one in progress"
        );
    }

    #[test]
    fn a_finished_series_offers_nothing() {
        let mut books = vec![book(1, Some(1), 1.0), book(2, Some(1), 2.0)];
        for b in &mut books {
            b.read = true;
            b.last_read_at = Some(100);
        }
        assert!(ids(&books).is_empty());
    }

    #[test]
    fn progress_counts_pages_or_text() {
        let pages = "[[2,3],[2,3],[4,3],[2,3]]";
        let comic = |s| progress_at(BookFormat::Cbz, pages, s, 0.0).unwrap();
        assert_eq!(comic(0), (0.25, false));
        assert_eq!(comic(3), (1.0, true));
        assert!(progress_at(BookFormat::Cbz, pages, 4, 0.0).is_err());
        let epub = |s, p| progress_at(BookFormat::Epub, "[100,800,100]", s, p).unwrap();
        assert_eq!(epub(1, 0.5), (0.5, false));
        assert!(epub(2, 0.9).1);
    }

    #[test]
    fn series_are_read_by_number() {
        let mut books = [
            book(1, Some(1), 10.0),
            book(2, Some(1), 9.5),
            book(3, Some(1), 0.0),
        ];
        books[2].number = None;
        books.sort_by(series_order);
        assert_eq!(books.map(|b| b.id), [2, 1, 3]);
    }
}
