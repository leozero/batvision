//! Versions (D102): a movie or episode with several files (a 1080p and a 4K copy, a
//! director's cut). The largest file is the default; a user's other choice is remembered
//! per item and applies on every device (their resume position is per item too).

use serde::Serialize;
use utoipa::ToSchema;

use crate::{
    db::{Db, now},
    error::{ApiError, ApiResult},
    library::media_info::ProbeFacts,
};

/// One file of a movie or episode.
#[derive(Debug, Clone, Serialize, ToSchema, PartialEq)]
pub struct Version {
    /// The media file id, to pass to `/api/playback` as `media_file_id`.
    pub id: i64,
    /// A short description, e.g. `4K · HDR · HEVC`; the file name until it is analyzed.
    pub label: String,
    pub file_name: String,
    pub size_bytes: i64,
    pub duration_ms: Option<i64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub video_codec: Option<String>,
    pub hdr: bool,
    /// Languages of the audio tracks (ISO 639-2, as in `PlaybackInfo`), without repeats.
    pub audio_languages: Vec<String>,
    /// The largest file, played unless the user picks another.
    pub default: bool,
    /// The one this user plays: their choice, else the default.
    pub selected: bool,
}

/// SQL subquery for a column (`mf.id`, `mf.duration_ms`…) of the file a user plays for an
/// item (`kind`, `id` and `user` are SQL expressions): their choice if it is still there,
/// else the largest one. Shared by `file_for` and the queries that read many items at once.
// The choice is joined rather than looked up in ORDER BY: the SQLite bundled with sqlx
// can't resolve an outer column (`m.id`) in a subquery of an ORDER BY.
macro_rules! played_file_sql {
    ($column:literal, $kind:literal, $id:literal, $user:literal) => {
        concat!(
            "(SELECT ",
            $column,
            " FROM media_files mf
              LEFT JOIN version_choices c ON c.user_id = ",
            $user,
            " AND c.item_kind = mf.item_kind
                AND c.item_id = mf.item_id AND c.media_file_id = mf.id
              WHERE mf.item_kind = ",
            $kind,
            " AND mf.item_id = ",
            $id,
            " AND mf.missing_since IS NULL
              ORDER BY c.media_file_id IS NOT NULL DESC, mf.size_bytes DESC, mf.id
              LIMIT 1)"
        )
    };
}
pub(crate) use played_file_sql;

/// The file `user_id` plays for an item: their choice if it is still there, else the
/// largest one. Without a user: the largest one.
pub async fn file_for(
    db: &Db,
    user_id: Option<i64>,
    kind: &str,
    item_id: i64,
) -> sqlx::Result<Option<i64>> {
    sqlx::query_scalar(concat!(
        "SELECT ",
        played_file_sql!("mf.id", "?1", "?2", "?3")
    ))
    .bind(kind)
    .bind(item_id)
    .bind(user_id)
    .fetch_one(db)
    .await
}

#[derive(sqlx::FromRow)]
struct FileRow {
    id: i64,
    path: String,
    size_bytes: i64,
    duration_ms: Option<i64>,
    video_codec: Option<String>,
    width: Option<i64>,
    height: Option<i64>,
    hdr: bool,
    audio_languages: Option<String>,
}

/// The versions of an item, largest first. From the facts kept in columns, not the
/// ffprobe JSON: every movie and episode page lists them (D117).
pub async fn list(db: &Db, user_id: i64, kind: &str, item_id: i64) -> sqlx::Result<Vec<Version>> {
    let rows: Vec<FileRow> = sqlx::query_as(
        "SELECT id, path, size_bytes, duration_ms, video_codec, width, height, hdr, audio_languages
         FROM media_files
         WHERE item_kind = ? AND item_id = ? AND missing_since IS NULL
         ORDER BY size_bytes DESC, id",
    )
    .bind(kind)
    .bind(item_id)
    .fetch_all(db)
    .await?;
    let selected = file_for(db, Some(user_id), kind, item_id).await?;
    Ok(rows
        .into_iter()
        .enumerate()
        .map(|(i, row)| {
            let facts = ProbeFacts::from_columns(
                row.duration_ms,
                row.video_codec,
                row.width,
                row.height,
                row.hdr,
                row.audio_languages.as_deref(),
            );
            describe(
                row.id,
                &row.path,
                row.size_bytes,
                row.duration_ms,
                facts.as_ref(),
                i == 0,
                selected == Some(row.id),
            )
        })
        .collect())
}

/// Plays `media_file_id` for this user from now on. It must be a present file of the
/// item. Picking the default forgets the choice, so a larger file added later wins.
pub async fn choose(
    db: &Db,
    user_id: i64,
    kind: &str,
    item_id: i64,
    media_file_id: i64,
) -> ApiResult<()> {
    let belongs: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM media_files WHERE id = ? AND item_kind = ? AND item_id = ?
           AND missing_since IS NULL)",
    )
    .bind(media_file_id)
    .bind(kind)
    .bind(item_id)
    .fetch_one(db)
    .await?;
    if !belongs {
        return Err(ApiError::bad_request(
            "unknown_version",
            "this file is not a version of this item",
        ));
    }
    if file_for(db, None, kind, item_id).await? == Some(media_file_id) {
        sqlx::query(
            "DELETE FROM version_choices WHERE user_id = ? AND item_kind = ? AND item_id = ?",
        )
        .bind(user_id)
        .bind(kind)
        .bind(item_id)
        .execute(db)
        .await?;
    } else {
        sqlx::query(
            "INSERT INTO version_choices (user_id, item_kind, item_id, media_file_id, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (user_id, item_kind, item_id) DO UPDATE SET
               media_file_id = excluded.media_file_id, updated_at = excluded.updated_at",
        )
        .bind(user_id)
        .bind(kind)
        .bind(item_id)
        .bind(media_file_id)
        .bind(now())
        .execute(db)
        .await?;
    }
    Ok(())
}

fn describe(
    id: i64,
    path: &str,
    size_bytes: i64,
    duration_ms: Option<i64>,
    facts: Option<&ProbeFacts>,
    default: bool,
    selected: bool,
) -> Version {
    let file_name = path.rsplit('/').next().unwrap_or(path).to_owned();
    let codec = facts.and_then(|f| f.video_codec.as_deref());
    let label = match (facts, codec) {
        (Some(f), Some(codec)) => {
            let mut parts = Vec::new();
            if let Some(resolution) = resolution_label(f.width, f.height) {
                parts.push(resolution);
            }
            if f.hdr {
                parts.push("HDR".to_owned());
            }
            parts.push(codec_name(codec));
            parts.join(" · ")
        }
        _ => file_name.clone(),
    };
    Version {
        id,
        label,
        file_name,
        size_bytes,
        duration_ms: duration_ms.or_else(|| facts.and_then(|f| f.duration_ms)),
        width: facts.and_then(|f| f.width),
        height: facts.and_then(|f| f.height),
        video_codec: codec.map(str::to_owned),
        hdr: facts.is_some_and(|f| f.hdr),
        audio_languages: facts.map(|f| f.audio_languages.clone()).unwrap_or_default(),
        default,
        selected,
    }
}

/// `4K`, `1080p`… from the width first: a scope movie in 1080p is 1920 × 800. Below
/// 720p, the height (`576p`).
pub fn resolution_label(width: Option<i64>, height: Option<i64>) -> Option<String> {
    let (w, h) = (width.unwrap_or(0), height.unwrap_or(0));
    Some(
        if w >= 3200 || h >= 2000 {
            "4K"
        } else if w >= 2400 || h >= 1400 {
            "1440p"
        } else if w >= 1700 || h >= 1000 {
            "1080p"
        } else if w >= 1200 || h >= 700 {
            "720p"
        } else if h > 0 {
            return Some(format!("{h}p"));
        } else if w > 0 {
            "SD"
        } else {
            return None;
        }
        .to_owned(),
    )
}

fn codec_name(codec: &str) -> String {
    match codec {
        "hevc" => "HEVC".into(),
        "h264" => "H.264".into(),
        "av1" => "AV1".into(),
        "vp9" => "VP9".into(),
        "mpeg4" => "MPEG-4".into(),
        "mpeg2video" => "MPEG-2".into(),
        other => other.to_uppercase(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library::media_info::{AudioTrack, MediaInfo, TrackKind, VideoStream};

    #[test]
    fn resolution_from_width_first() {
        assert_eq!(
            resolution_label(Some(3840), Some(1600)).as_deref(),
            Some("4K")
        );
        assert_eq!(
            resolution_label(Some(1920), Some(800)).as_deref(),
            Some("1080p")
        );
        assert_eq!(
            resolution_label(Some(1280), Some(536)).as_deref(),
            Some("720p")
        );
        assert_eq!(
            resolution_label(Some(720), Some(576)).as_deref(),
            Some("576p")
        );
        assert_eq!(resolution_label(None, None), None);
    }

    fn audio(language: &str) -> AudioTrack {
        AudioTrack {
            index: 1,
            codec: "aac".into(),
            language: Some(language.into()),
            title: None,
            channels: Some(2),
            default: false,
            kind: TrackKind::Normal,
        }
    }

    #[test]
    fn label_and_languages() {
        let info = MediaInfo {
            duration_ms: Some(1000),
            container: None,
            size_bytes: None,
            bitrate: None,
            video: Some(VideoStream {
                index: 0,
                codec: "hevc".into(),
                profile: None,
                width: Some(3840),
                height: Some(2160),
                bit_depth: Some(10),
                hdr: true,
            }),
            audio: vec![audio("fre"), audio("eng"), audio("fr")],
            subtitles: vec![],
        };
        let v = describe(
            7,
            "Movies/Heat (1995)/Heat 4K.mkv",
            10,
            None,
            Some(&ProbeFacts::of(Some(&info))),
            true,
            false,
        );
        assert_eq!(v.label, "4K · HDR · HEVC");
        assert_eq!(v.file_name, "Heat 4K.mkv");
        assert_eq!(v.audio_languages, ["fre", "eng"]);
        assert_eq!(v.duration_ms, Some(1000));
        let unknown = describe(
            8,
            "Movies/Heat (1995)/Heat.mkv",
            10,
            None,
            None,
            false,
            true,
        );
        assert_eq!(unknown.label, "Heat.mkv");
    }
}
