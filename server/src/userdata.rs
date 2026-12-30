//! Per-user playback state: progress, played flags, "next up".

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    db::{Db, now},
    error::{ApiError, ApiResult},
    library::{books, versions},
};

/// Below this, a stopped item isn't worth resuming (trailer, accidental click).
pub const MIN_RESUME_MS: i64 = 60_000;
/// Watched past this share of its duration, an item counts as played.
pub const PLAYED_RATIO: f64 = 0.9;
/// How far a player held back (another device watched the item since it opened) must
/// play on before it takes over (D129): enough to tell watching from a player left open.
pub const TAKE_OVER_MS: i64 = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum PlayableKind {
    Movie,
    Episode,
}

impl PlayableKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Movie => "movie",
            Self::Episode => "episode",
        }
    }
}

/// What a device can keep: what plays, and books (D132).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "TEXT", rename_all = "lowercase")]
pub enum DownloadKind {
    Movie,
    Episode,
    Book,
}

impl DownloadKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Movie => "movie",
            Self::Episode => "episode",
            Self::Book => "book",
        }
    }

    /// `None` for a book.
    pub fn playable(self) -> Option<PlayableKind> {
        match self {
            Self::Movie => Some(PlayableKind::Movie),
            Self::Episode => Some(PlayableKind::Episode),
            Self::Book => None,
        }
    }
}

/// What a progress report means for the stored state. Pure, for testing.
#[derive(Debug, PartialEq, Eq)]
pub enum ProgressOutcome {
    /// Store this resume position.
    Resume(i64),
    /// Too early to resume later: nothing to resume.
    NotStarted,
    /// Watched to the end (or close enough).
    Played,
}

pub fn progress_outcome(position_ms: i64, duration_ms: Option<i64>) -> ProgressOutcome {
    if let Some(duration) = duration_ms.filter(|d| *d > 0)
        && position_ms as f64 >= duration as f64 * PLAYED_RATIO
    {
        return ProgressOutcome::Played;
    }
    if position_ms < MIN_RESUME_MS {
        ProgressOutcome::NotStarted
    } else {
        ProgressOutcome::Resume(position_ms)
    }
}

/// The duration of the version `user_id` plays (D102); of the default version without a
/// user (downloads are made from it).
async fn duration_of(
    db: &Db,
    user_id: Option<i64>,
    kind: PlayableKind,
    id: i64,
) -> ApiResult<Option<i64>> {
    let Some(file) = versions::file_for(db, user_id, kind.as_str(), id).await? else {
        return Ok(None);
    };
    Ok(
        sqlx::query_scalar("SELECT duration_ms FROM media_files WHERE id = ?")
            .bind(file)
            .fetch_optional(db)
            .await?
            .flatten(),
    )
}

async fn ensure_exists(db: &Db, kind: PlayableKind, id: i64) -> ApiResult<()> {
    let exists: bool = match kind {
        PlayableKind::Movie => sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM movies WHERE id = ? AND missing_since IS NULL)",
        ),
        PlayableKind::Episode => sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM episodes WHERE id = ? AND missing_since IS NULL)",
        ),
    }
    .bind(id)
    .fetch_one(db)
    .await?;
    if exists {
        Ok(())
    } else {
        Err(ApiError::NotFound)
    }
}

/// What to do with a progress report (D129). Pure, for testing.
#[derive(Debug, PartialEq, Eq)]
pub enum ReportDecision {
    /// Store it. `took_over`: the device was held back and has now played on enough.
    Record { took_over: bool },
    /// Ignore it: another device watched the item after this player opened. `from_ms`
    /// is where this player stood when it was first held back.
    Hold { from_ms: i64 },
}

/// `last_write`: which device last wrote the item's state (`None` before D129) and when;
/// `open`: when this device opened the item's player and where it was first held back.
pub fn decide_report(
    device_id: i64,
    last_write: Option<(Option<i64>, i64)>,
    open: Option<(i64, Option<i64>)>,
    position_ms: i64,
) -> ReportDecision {
    let Some((Some(writer), written_at)) = last_write else {
        return ReportDecision::Record { took_over: false };
    };
    if writer == device_id || open.is_some_and(|(opened_at, _)| written_at <= opened_at) {
        return ReportDecision::Record { took_over: false };
    }
    let from_ms = open.and_then(|(_, held)| held).unwrap_or(position_ms);
    if position_ms - from_ms >= TAKE_OVER_MS {
        ReportDecision::Record { took_over: true }
    } else {
        ReportDecision::Hold { from_ms }
    }
}

/// Notes that `device_id` opened an item's player. `fresh`: opened from the item, on the
/// state just read; otherwise the same player restarting (a seek, another track, a
/// retry), which keeps the time it was opened.
pub async fn note_open(
    db: &Db,
    device_id: i64,
    kind: PlayableKind,
    id: i64,
    fresh: bool,
) -> ApiResult<()> {
    let query = if fresh {
        "INSERT INTO playback_opens (device_id, item_kind, item_id, opened_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (device_id, item_kind, item_id) DO UPDATE SET
           opened_at = excluded.opened_at, held_from_ms = NULL"
    } else {
        "INSERT INTO playback_opens (device_id, item_kind, item_id, opened_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (device_id, item_kind, item_id) DO NOTHING"
    };
    sqlx::query(query)
        .bind(device_id)
        .bind(kind.as_str())
        .bind(id)
        .bind(now())
        .execute(db)
        .await?;
    Ok(())
}

/// What a progress report did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Recorded {
    /// The item is played (now, or already when the report was held back).
    pub played: bool,
    /// Not stored: another device watched the item since this player opened (D129).
    pub held: bool,
}

/// Records a playback position reported by `device_id`, unless another device watched
/// the item after this player opened (D129).
pub async fn record_progress(
    db: &Db,
    user_id: i64,
    device_id: i64,
    kind: PlayableKind,
    id: i64,
    position_ms: i64,
) -> ApiResult<Recorded> {
    ensure_exists(db, kind, id).await?;
    let position_ms = position_ms.max(0);
    let last_write: Option<(Option<i64>, i64, bool)> = sqlx::query_as(
        "SELECT updated_by_device, updated_at, played FROM user_item_data
         WHERE user_id = ? AND item_kind = ? AND item_id = ?",
    )
    .bind(user_id)
    .bind(kind.as_str())
    .bind(id)
    .fetch_optional(db)
    .await?;
    let open: Option<(i64, Option<i64>)> = sqlx::query_as(
        "SELECT opened_at, held_from_ms FROM playback_opens
         WHERE device_id = ? AND item_kind = ? AND item_id = ?",
    )
    .bind(device_id)
    .bind(kind.as_str())
    .bind(id)
    .fetch_optional(db)
    .await?;
    let now = now();
    match decide_report(
        device_id,
        last_write.map(|(by, at, _)| (by, at)),
        open,
        position_ms,
    ) {
        ReportDecision::Hold { from_ms } => {
            // Opened before this was known (no open noted): as if before everything.
            sqlx::query(
                "INSERT INTO playback_opens (device_id, item_kind, item_id, opened_at, held_from_ms)
                 VALUES (?, ?, ?, 0, ?)
                 ON CONFLICT (device_id, item_kind, item_id) DO UPDATE SET held_from_ms = excluded.held_from_ms",
            )
            .bind(device_id)
            .bind(kind.as_str())
            .bind(id)
            .bind(from_ms)
            .execute(db)
            .await?;
            return Ok(Recorded {
                played: last_write.is_some_and(|(_, _, played)| played),
                held: true,
            });
        }
        ReportDecision::Record { took_over: true } => {
            tracing::info!(
                device_id,
                kind = kind.as_str(),
                id,
                "player took over the item"
            );
            note_open(db, device_id, kind, id, true).await?;
        }
        ReportDecision::Record { took_over: false } => {}
    }
    let duration = duration_of(db, Some(user_id), kind, id).await?;
    match progress_outcome(position_ms, duration) {
        ProgressOutcome::Played => {
            mark(db, user_id, Some(device_id), kind.as_str(), id, true, now).await?;
            Ok(Recorded {
                played: true,
                held: false,
            })
        }
        outcome => {
            let position = match outcome {
                ProgressOutcome::Resume(p) => p,
                _ => 0,
            };
            // Rewatching a played item keeps it played: only the position moves.
            sqlx::query(
                "INSERT INTO user_item_data
                   (user_id, item_kind, item_id, position_ms, last_played_at, updated_at, updated_by_device)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6)
                 ON CONFLICT (user_id, item_kind, item_id) DO UPDATE SET
                   position_ms = excluded.position_ms,
                   last_played_at = excluded.last_played_at,
                   updated_at = excluded.updated_at,
                   updated_by_device = excluded.updated_by_device",
            )
            .bind(user_id)
            .bind(kind.as_str())
            .bind(id)
            .bind(position)
            .bind(now)
            .bind(device_id)
            .execute(db)
            .await?;
            Ok(Recorded {
                played: false,
                held: false,
            })
        }
    }
}

async fn mark(
    db: &Db,
    user_id: i64,
    device_id: Option<i64>,
    kind: &str,
    id: i64,
    played: bool,
    now: i64,
) -> ApiResult<()> {
    if played {
        sqlx::query(
            "INSERT INTO user_item_data
               (user_id, item_kind, item_id, position_ms, played, play_count, last_played_at, updated_at,
                updated_by_device)
             VALUES (?1, ?2, ?3, 0, 1, 1, ?4, ?4, ?5)
             ON CONFLICT (user_id, item_kind, item_id) DO UPDATE SET
               play_count = user_item_data.play_count + (CASE WHEN user_item_data.played = 0
                   OR user_item_data.position_ms > 0 THEN 1 ELSE 0 END),
               position_ms = 0, played = 1,
               last_played_at = excluded.last_played_at, updated_at = excluded.updated_at,
               updated_by_device = excluded.updated_by_device",
        )
    } else {
        sqlx::query(
            "INSERT INTO user_item_data (user_id, item_kind, item_id, updated_at, updated_by_device)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (user_id, item_kind, item_id) DO UPDATE SET
               position_ms = 0, played = 0, updated_at = excluded.updated_at,
               updated_by_device = excluded.updated_by_device",
        )
    }
    .bind(user_id)
    .bind(kind)
    .bind(id)
    .bind(now)
    .bind(device_id)
    .execute(db)
    .await?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum MarkableKind {
    Movie,
    Episode,
    Season,
    Series,
}

/// Marks an item (or every episode of a season/series) played or unplayed.
pub async fn set_played(
    db: &Db,
    user_id: i64,
    device_id: i64,
    kind: MarkableKind,
    id: i64,
    played: bool,
) -> ApiResult<()> {
    let now = now();
    match kind {
        MarkableKind::Movie => {
            ensure_exists(db, PlayableKind::Movie, id).await?;
            mark(db, user_id, Some(device_id), "movie", id, played, now).await
        }
        MarkableKind::Episode => {
            ensure_exists(db, PlayableKind::Episode, id).await?;
            mark(db, user_id, Some(device_id), "episode", id, played, now).await
        }
        MarkableKind::Season | MarkableKind::Series => {
            let episodes: Vec<i64> = match kind {
                MarkableKind::Season => sqlx::query_scalar(
                    "SELECT id FROM episodes WHERE season_id = ? AND missing_since IS NULL",
                ),
                _ => sqlx::query_scalar(
                    "SELECT id FROM episodes WHERE series_id = ? AND missing_since IS NULL",
                ),
            }
            .bind(id)
            .fetch_all(db)
            .await?;
            if episodes.is_empty() {
                return Err(ApiError::NotFound);
            }
            for episode in episodes {
                mark(
                    db,
                    user_id,
                    Some(device_id),
                    "episode",
                    episode,
                    played,
                    now,
                )
                .await?;
            }
            Ok(())
        }
    }
}

/// Previous and next episode of a series. Specials (season 0) come after the
/// regular seasons, so they never interrupt the main story.
pub async fn neighbours(
    db: &Db,
    series_id: i64,
    season: i64,
    episode: i64,
) -> ApiResult<(Option<i64>, Option<i64>)> {
    let key = (i64::from(season == 0), season, episode);
    let previous = sqlx::query_scalar(
        "SELECT id FROM episodes WHERE series_id = ?1 AND missing_since IS NULL
           AND (season_number = 0, season_number, episode_number) < (?2, ?3, ?4)
         ORDER BY season_number = 0 DESC, season_number DESC, episode_number DESC LIMIT 1",
    )
    .bind(series_id)
    .bind(key.0)
    .bind(key.1)
    .bind(key.2)
    .fetch_optional(db)
    .await?;
    let next = sqlx::query_scalar(
        "SELECT id FROM episodes WHERE series_id = ?1 AND missing_since IS NULL
           AND (season_number = 0, season_number, episode_number) > (?2, ?3, ?4)
         ORDER BY season_number = 0, season_number, episode_number LIMIT 1",
    )
    .bind(series_id)
    .bind(key.0)
    .bind(key.1)
    .bind(key.2)
    .fetch_optional(db)
    .await?;
    Ok((previous, next))
}

#[derive(sqlx::FromRow)]
struct LastWatched {
    id: i64,
    season_number: i64,
    episode_number: i64,
    played: bool,
    position_ms: i64,
}

async fn last_watched(db: &Db, user_id: i64, series_id: i64) -> ApiResult<Option<LastWatched>> {
    Ok(sqlx::query_as(
        "SELECT e.id, e.season_number, e.episode_number, d.played, d.position_ms
         FROM user_item_data d JOIN episodes e ON d.item_kind = 'episode' AND e.id = d.item_id
         WHERE d.user_id = ? AND e.series_id = ? AND e.missing_since IS NULL
           AND d.last_played_at IS NOT NULL
         ORDER BY d.last_played_at DESC, e.season_number DESC, e.episode_number DESC LIMIT 1",
    )
    .bind(user_id)
    .bind(series_id)
    .fetch_optional(db)
    .await?)
}

/// First unwatched episode after (season, episode), in viewing order.
async fn next_unplayed_after(
    db: &Db,
    user_id: i64,
    series_id: i64,
    after: Option<(i64, i64)>,
) -> ApiResult<Option<i64>> {
    let (s0, season, episode) = match after {
        Some((s, e)) => (i64::from(s == 0), s, e),
        None => (-1, -1, -1),
    };
    Ok(sqlx::query_scalar(
        "SELECT e.id FROM episodes e WHERE e.series_id = ?1 AND e.missing_since IS NULL
           AND (e.season_number = 0, e.season_number, e.episode_number) > (?2, ?3, ?4)
           AND NOT EXISTS (SELECT 1 FROM user_item_data d WHERE d.user_id = ?5
               AND d.item_kind = 'episode' AND d.item_id = e.id AND d.played = 1)
         ORDER BY e.season_number = 0, e.season_number, e.episode_number LIMIT 1",
    )
    .bind(series_id)
    .bind(s0)
    .bind(season)
    .bind(episode)
    .bind(user_id)
    .fetch_optional(db)
    .await?)
}

/// The episode a series' play button starts: the one in progress, else the next
/// unwatched one after the last watched, else the first unwatched.
pub async fn series_up_next(db: &Db, user_id: i64, series_id: i64) -> ApiResult<Option<i64>> {
    match last_watched(db, user_id, series_id).await? {
        // In progress, or started then abandoned early: that's still the one to watch.
        Some(last) if !last.played => Ok(Some(last.id)),
        Some(last) => {
            let after = (last.season_number, last.episode_number);
            match next_unplayed_after(db, user_id, series_id, Some(after)).await? {
                Some(id) => Ok(Some(id)),
                None => next_unplayed_after(db, user_id, series_id, None).await,
            }
        }
        None => next_unplayed_after(db, user_id, series_id, None).await,
    }
}

/// A row of "Continue watching": (kind, id), most recent first, one episode per series.
pub async fn continue_watching(
    db: &Db,
    user_id: i64,
    limit: usize,
) -> ApiResult<Vec<(PlayableKind, i64)>> {
    let rows: Vec<(String, i64, Option<i64>)> = sqlx::query_as(
        "SELECT d.item_kind, d.item_id, e.series_id
         FROM user_item_data d
         LEFT JOIN movies m ON d.item_kind = 'movie' AND m.id = d.item_id
         LEFT JOIN episodes e ON d.item_kind = 'episode' AND e.id = d.item_id
         WHERE d.user_id = ? AND d.position_ms > 0
           AND COALESCE(m.missing_since, e.missing_since) IS NULL
           AND (m.id IS NOT NULL OR e.id IS NOT NULL)
         ORDER BY d.last_played_at DESC",
    )
    .bind(user_id)
    .fetch_all(db)
    .await?;
    let mut seen_series = std::collections::HashSet::new();
    Ok(rows
        .into_iter()
        .filter(|(_, _, series)| series.is_none_or(|s| seen_series.insert(s)))
        .map(|(kind, id, _)| {
            let kind = if kind == "movie" {
                PlayableKind::Movie
            } else {
                PlayableKind::Episode
            };
            (kind, id)
        })
        .take(limit)
        .collect())
}

/// "Next up": for each series recently watched (most recent first) whose last
/// watched episode is finished, the next unwatched episode.
pub async fn next_up(db: &Db, user_id: i64, limit: usize) -> ApiResult<Vec<i64>> {
    let series: Vec<i64> = sqlx::query_scalar(
        "SELECT e.series_id FROM user_item_data d
         JOIN episodes e ON d.item_kind = 'episode' AND e.id = d.item_id
         WHERE d.user_id = ? AND d.last_played_at IS NOT NULL
         GROUP BY e.series_id ORDER BY MAX(d.last_played_at) DESC LIMIT 50",
    )
    .bind(user_id)
    .fetch_all(db)
    .await?;
    let mut episodes = Vec::new();
    for series_id in series {
        let Some(last) = last_watched(db, user_id, series_id).await? else {
            continue;
        };
        let next = if !last.played {
            if last.position_ms > 0 {
                continue; // in progress: already in "Continue watching"
            }
            // Opened then stopped early: still the next one to watch.
            Some(last.id)
        } else {
            let after = (last.season_number, last.episode_number);
            next_unplayed_after(db, user_id, series_id, Some(after)).await?
        };
        if let Some(id) = next {
            episodes.push(id);
            if episodes.len() >= limit {
                break;
            }
        }
    }
    Ok(episodes)
}

/// One progress record made offline, uploaded when the device is back online.
#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct OfflineProgress {
    pub kind: DownloadKind,
    pub id: i64,
    /// Films and episodes.
    #[serde(default)]
    pub position_ms: i64,
    /// Watched, or read, to the end.
    pub played: bool,
    /// Books: the page or document, and how far in it, as in `BookProgressRequest`.
    #[serde(default)]
    pub section: usize,
    #[serde(default)]
    pub section_progress: f64,
    /// When it happened on the device, Unix seconds.
    pub at: i64,
}

/// Applies offline records. The most recent watch wins: a record older than what the
/// server already has (watched elsewhere since) is ignored. Returns how many applied.
pub async fn apply_offline(
    db: &Db,
    user_id: i64,
    device_id: i64,
    records: &[OfflineProgress],
) -> ApiResult<usize> {
    let now = now();
    let mut applied = 0;
    let mut sorted: Vec<&OfflineProgress> = records.iter().collect();
    sorted.sort_by_key(|r| r.at);
    for r in sorted {
        // A clock in the future must not lock the item forever.
        let at = r.at.min(now);
        let Some(kind) = r.kind.playable() else {
            if books::apply_offline(db, user_id, r, at).await? {
                applied += 1;
            }
            continue;
        };
        let exists: bool = match kind {
            PlayableKind::Movie => {
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM movies WHERE id = ?)")
            }
            PlayableKind::Episode => {
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM episodes WHERE id = ?)")
            }
        }
        .bind(r.id)
        .fetch_one(db)
        .await?;
        if !exists {
            continue;
        }
        let current: Option<Option<i64>> = sqlx::query_scalar(
            "SELECT last_played_at FROM user_item_data WHERE user_id = ? AND item_kind = ? AND item_id = ?",
        )
        .bind(user_id)
        .bind(r.kind.as_str())
        .bind(r.id)
        .fetch_optional(db)
        .await?;
        if current.flatten().is_some_and(|server_at| server_at > at) {
            continue;
        }
        // Played offline: a downloaded copy, made from the default version.
        let duration = duration_of(db, None, kind, r.id).await?;
        let played =
            r.played || progress_outcome(r.position_ms, duration) == ProgressOutcome::Played;
        let position = match progress_outcome(r.position_ms.max(0), duration) {
            ProgressOutcome::Resume(p) if !played => p,
            _ => 0,
        };
        sqlx::query(
            "INSERT INTO user_item_data
               (user_id, item_kind, item_id, position_ms, played, play_count, last_played_at, updated_at,
                updated_by_device)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6, ?7, ?8)
             ON CONFLICT (user_id, item_kind, item_id) DO UPDATE SET
               play_count = user_item_data.play_count + (CASE WHEN ?5 = 1 AND user_item_data.played = 0 THEN 1 ELSE 0 END),
               played = CASE WHEN ?5 = 1 THEN 1 ELSE user_item_data.played END,
               position_ms = excluded.position_ms,
               last_played_at = excluded.last_played_at,
               updated_at = excluded.updated_at,
               updated_by_device = excluded.updated_by_device",
        )
        .bind(user_id)
        .bind(r.kind.as_str())
        .bind(r.id)
        .bind(position)
        .bind(played)
        .bind(at)
        .bind(now)
        .bind(device_id)
        .execute(db)
        .await?;
        applied += 1;
    }
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_from_a_player_opened_before_another_watch_are_held() {
        let record = ReportDecision::Record { took_over: false };
        // Nothing stored yet, stored before D129, or last written by this device.
        assert_eq!(decide_report(1, None, None, 5_000), record);
        assert_eq!(decide_report(1, Some((None, 100)), None, 5_000), record);
        assert_eq!(
            decide_report(1, Some((Some(1), 100)), Some((50, None)), 5_000),
            record
        );
        // Another device wrote before this player opened: this one saw it.
        assert_eq!(
            decide_report(1, Some((Some(2), 100)), Some((100, None)), 5_000),
            record
        );
        // …or after: held from where it stands, also when its opening wasn't noted.
        assert_eq!(
            decide_report(1, Some((Some(2), 101)), Some((100, None)), 5_000),
            ReportDecision::Hold { from_ms: 5_000 }
        );
        assert_eq!(
            decide_report(1, Some((Some(2), 101)), None, 5_000),
            ReportDecision::Hold { from_ms: 5_000 }
        );
        // Played on 30 s from there, it takes over; backwards, it stays held.
        assert_eq!(
            decide_report(1, Some((Some(2), 101)), Some((100, Some(5_000))), 34_000),
            ReportDecision::Hold { from_ms: 5_000 }
        );
        assert_eq!(
            decide_report(1, Some((Some(2), 101)), Some((100, Some(5_000))), 35_000),
            ReportDecision::Record { took_over: true }
        );
        assert_eq!(
            decide_report(1, Some((Some(2), 101)), Some((100, Some(5_000))), 1_000),
            ReportDecision::Hold { from_ms: 5_000 }
        );
    }

    #[test]
    fn progress_outcomes() {
        let hour = Some(3_600_000);
        assert_eq!(progress_outcome(10_000, hour), ProgressOutcome::NotStarted);
        assert_eq!(
            progress_outcome(600_000, hour),
            ProgressOutcome::Resume(600_000)
        );
        assert_eq!(
            progress_outcome(3_240_000, hour),
            ProgressOutcome::Played,
            "90 %"
        );
        assert_eq!(
            progress_outcome(3_239_999, hour),
            ProgressOutcome::Resume(3_239_999)
        );
        assert_eq!(
            progress_outcome(600_000, None),
            ProgressOutcome::Resume(600_000),
            "unknown duration"
        );
    }
}
