//! Home screen, search, progress reports and track preferences.

use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use std::collections::HashMap;

use super::{
    books::{self, BookSummary, ShelfItem},
    library::{self, BrowseQuery, MovieSummary, SeriesSummary, SortOrder},
};
use crate::{
    AppState,
    auth::{CurrentDevice, User},
    error::{ApiError, ApiResult},
    library::versions,
    playback::SubtitleMode,
    userdata::{self, MarkableKind, PlayableKind},
};

// ---- Progress ---------------------------------------------------------------------------

#[derive(Deserialize, ToSchema)]
pub struct ProgressReport {
    pub kind: PlayableKind,
    pub id: i64,
    pub position_ms: i64,
}

#[derive(Serialize, ToSchema)]
pub struct ProgressResult {
    /// True once watched past 90 %: the client can offer the next episode.
    pub played: bool,
    /// Not recorded: another device watched this item after this player opened, and this
    /// one hasn't played on 30 s since (D129).
    pub held: bool,
}

/// Reports the playback position (every few seconds, on pause and on exit).
#[utoipa::path(post, path = "/api/progress", tag = "playback", security(("bearer" = [])),
    request_body = ProgressReport,
    responses((status = 200, body = ProgressResult), (status = 404, body = crate::error::ErrorBody)))]
pub async fn report_progress(
    State(state): State<AppState>,
    current: CurrentDevice,
    Json(report): Json<ProgressReport>,
) -> ApiResult<Json<ProgressResult>> {
    let recorded = userdata::record_progress(
        &state.db,
        current.user.id,
        current.device_id,
        report.kind,
        report.id,
        report.position_ms,
    )
    .await?;
    Ok(Json(ProgressResult {
        played: recorded.played,
        held: recorded.held,
    }))
}

#[derive(Deserialize, ToSchema)]
pub struct SetPlayedRequest {
    pub played: bool,
}

/// Marks a movie, an episode, or every episode of a season or series as (un)watched.
#[utoipa::path(put, path = "/api/played/{kind}/{id}", tag = "playback", security(("bearer" = [])),
    params(("kind" = MarkableKind, Path), ("id" = i64, Path)), request_body = SetPlayedRequest,
    responses((status = 204), (status = 404, body = crate::error::ErrorBody)))]
pub async fn set_played(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path((kind, id)): Path<(MarkableKind, i64)>,
    Json(req): Json<SetPlayedRequest>,
) -> ApiResult<StatusCode> {
    userdata::set_played(
        &state.db,
        current.user.id,
        current.device_id,
        kind,
        id,
        req.played,
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---- Home -------------------------------------------------------------------------------

/// A movie or an episode, ready to show as a card.
#[derive(Clone, Serialize, ToSchema)]
pub struct HomeItem {
    pub kind: PlayableKind,
    pub id: i64,
    /// Movie title, or series title for an episode.
    pub title: String,
    /// Episode title.
    pub subtitle: Option<String>,
    pub series_id: Option<i64>,
    pub season_number: Option<i64>,
    pub episode_number: Option<i64>,
    pub overview: Option<String>,
    /// Wide image: movie backdrop, episode still (or series backdrop).
    pub image_path: Option<String>,
    pub backdrop_path: Option<String>,
    pub poster_path: Option<String>,
    pub position_ms: i64,
    pub duration_ms: Option<i64>,
}

/// Cards for several items, in the order given, with a query per kind whatever their
/// number: Home shows forty and a device's download plan can hold hundreds (D123).
/// An item that isn't there (any more) is `NotFound`, as when each was read alone.
pub async fn item_cards(
    state: &AppState,
    user: &User,
    items: &[(PlayableKind, i64)],
) -> ApiResult<Vec<HomeItem>> {
    let ids_of = |kind: PlayableKind| {
        let ids: Vec<i64> = items
            .iter()
            .filter(|(k, _)| *k == kind)
            .map(|(_, id)| *id)
            .collect();
        serde_json::to_string(&ids).expect("serializable")
    };
    let mut cards: HashMap<(PlayableKind, i64), HomeItem> = HashMap::new();
    if items.iter().any(|(k, _)| *k == PlayableKind::Movie) {
        let movies: Vec<MovieCard> = sqlx::query_as(concat!(
            "SELECT m.id,
               COALESCE(
                 (SELECT title FROM translations WHERE item_kind = 'movie' AND item_id = m.id AND language = ?1),
                 (SELECT title FROM translations WHERE item_kind = 'movie' AND item_id = m.id AND language = ?2),
                 m.parsed_title) AS title,
               COALESCE(
                 (SELECT overview FROM translations WHERE item_kind = 'movie' AND item_id = m.id AND language = ?1),
                 (SELECT overview FROM translations WHERE item_kind = 'movie' AND item_id = m.id AND language = ?2)
               ) AS overview,
               m.poster_path, m.backdrop_path,
               COALESCE((SELECT position_ms FROM user_item_data u
                  WHERE u.user_id = ?3 AND u.item_kind = 'movie' AND u.item_id = m.id), 0) AS position_ms,
               -- The duration of the version this user plays (D102).
               ",
            versions::played_file_sql!("mf.duration_ms", "'movie'", "m.id", "?3"),
            " AS duration_ms
             FROM movies m
             WHERE m.missing_since IS NULL AND m.id IN (SELECT value FROM json_each(?4))",
        ))
        .bind(&user.language)
        .bind(&state.config.default_language)
        .bind(user.id)
        .bind(ids_of(PlayableKind::Movie))
        .fetch_all(&state.db)
        .await?;
        for m in movies {
            cards.insert(
                (PlayableKind::Movie, m.id),
                HomeItem {
                    kind: PlayableKind::Movie,
                    id: m.id,
                    title: m.title,
                    subtitle: None,
                    series_id: None,
                    season_number: None,
                    episode_number: None,
                    overview: m.overview,
                    image_path: m.backdrop_path.clone(),
                    backdrop_path: m.backdrop_path,
                    poster_path: m.poster_path,
                    position_ms: m.position_ms,
                    duration_ms: m.duration_ms,
                },
            );
        }
    }
    if items.iter().any(|(k, _)| *k == PlayableKind::Episode) {
        let episodes: Vec<EpisodeCard> = sqlx::query_as(
            "SELECT e.id, e.series_id, e.season_number, e.episode_number,
               COALESCE(
                 (SELECT title FROM translations WHERE item_kind = 'episode' AND item_id = e.id AND language = ?1),
                 (SELECT title FROM translations WHERE item_kind = 'episode' AND item_id = e.id AND language = ?2)
               ) AS title,
               COALESCE(
                 (SELECT overview FROM translations WHERE item_kind = 'episode' AND item_id = e.id AND language = ?1),
                 (SELECT overview FROM translations WHERE item_kind = 'episode' AND item_id = e.id AND language = ?2)
               ) AS overview,
               e.still_path,
               (SELECT duration_ms FROM media_files mf
                WHERE mf.item_kind = 'episode' AND mf.item_id = e.id AND mf.missing_since IS NULL
                ORDER BY size_bytes DESC LIMIT 1) AS duration_ms,
               COALESCE((SELECT position_ms FROM user_item_data u
                  WHERE u.user_id = ?3 AND u.item_kind = 'episode' AND u.item_id = e.id), 0) AS position_ms,
               COALESCE(
                 (SELECT title FROM translations WHERE item_kind = 'series' AND item_id = s.id AND language = ?1),
                 (SELECT title FROM translations WHERE item_kind = 'series' AND item_id = s.id AND language = ?2),
                 s.parsed_title) AS series_title,
               s.poster_path, s.backdrop_path
             FROM episodes e JOIN series s ON s.id = e.series_id
             WHERE e.missing_since IS NULL AND e.id IN (SELECT value FROM json_each(?4))",
        )
        .bind(&user.language)
        .bind(&state.config.default_language)
        .bind(user.id)
        .bind(ids_of(PlayableKind::Episode))
        .fetch_all(&state.db)
        .await?;
        for e in episodes {
            cards.insert(
                (PlayableKind::Episode, e.id),
                HomeItem {
                    kind: PlayableKind::Episode,
                    id: e.id,
                    title: e.series_title,
                    subtitle: e.title,
                    series_id: Some(e.series_id),
                    season_number: Some(e.season_number),
                    episode_number: Some(e.episode_number),
                    overview: e.overview,
                    image_path: e.still_path.or_else(|| e.backdrop_path.clone()),
                    backdrop_path: e.backdrop_path,
                    poster_path: e.poster_path,
                    position_ms: e.position_ms,
                    duration_ms: e.duration_ms,
                },
            );
        }
    }
    items
        .iter()
        // The same item twice (cannot happen today) gets its card twice.
        .map(|key| cards.get(key).cloned().ok_or(ApiError::NotFound))
        .collect()
}

#[derive(sqlx::FromRow)]
struct MovieCard {
    id: i64,
    title: String,
    overview: Option<String>,
    poster_path: Option<String>,
    backdrop_path: Option<String>,
    position_ms: i64,
    duration_ms: Option<i64>,
}

#[derive(sqlx::FromRow)]
struct EpisodeCard {
    id: i64,
    series_id: i64,
    season_number: i64,
    episode_number: i64,
    title: Option<String>,
    overview: Option<String>,
    still_path: Option<String>,
    duration_ms: Option<i64>,
    position_ms: i64,
    series_title: String,
    poster_path: Option<String>,
    backdrop_path: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub struct Home {
    /// Big banner at the top: what's in progress, else what's next, else the latest movie.
    pub hero: Option<HomeItem>,
    pub continue_watching: Vec<HomeItem>,
    pub next_up: Vec<HomeItem>,
    pub recent_movies: Vec<MovieSummary>,
    pub recent_series: Vec<SeriesSummary>,
    /// Best TMDB ratings with enough votes to mean something (D76).
    pub top_rated_movies: Vec<MovieSummary>,
    /// Books in progress, and the next volume of series (D130).
    pub continue_reading: Vec<BookSummary>,
    pub recent_books: Vec<ShelfItem>,
}

/// Votes a movie needs to enter the top-rated rail: fewer lets obscure titles in (D76).
pub const TOP_RATED_MIN_VOTES: i64 = 50;

fn recent(sort: SortOrder) -> BrowseQuery {
    BrowseQuery {
        library_id: None,
        sort,
        order: None,
        limit: Some(20),
        offset: None,
        watched: None,
    }
}

#[utoipa::path(get, path = "/api/home", tag = "library", security(("bearer" = [])),
    responses((status = 200, body = Home)))]
pub async fn home(State(state): State<AppState>, current: CurrentDevice) -> ApiResult<Json<Home>> {
    let user = &current.user;
    let watching = userdata::continue_watching(&state.db, user.id, 20).await?;
    let continue_watching = item_cards(&state, user, &watching).await?;
    let next: Vec<(PlayableKind, i64)> = userdata::next_up(&state.db, user.id, 20)
        .await?
        .into_iter()
        .map(|id| (PlayableKind::Episode, id))
        .collect();
    let next_up = item_cards(&state, user, &next).await?;
    let recent_movies = library::query_movies(&state, user, &recent(SortOrder::Added), None)
        .await?
        .items;
    let recent_series = library::query_series(&state, user, &recent(SortOrder::Added), None)
        .await?
        .items;
    let top_ids: Vec<i64> = sqlx::query_scalar(
        "SELECT r.item_id FROM ratings r JOIN movies m ON m.id = r.item_id AND m.missing_since IS NULL
         WHERE r.item_kind = 'movie' AND r.source = 'tmdb' AND r.votes >= ?
         ORDER BY r.value / r.scale DESC, r.votes DESC LIMIT 20",
    )
    .bind(TOP_RATED_MIN_VOTES)
    .fetch_all(&state.db)
    .await?;
    let top_rated_movies = if top_ids.is_empty() {
        Vec::new()
    } else {
        library::query_movies(&state, user, &recent(SortOrder::Rating), Some(&top_ids))
            .await?
            .items
    };

    let hero = match continue_watching.first().or(next_up.first()) {
        Some(item) => Some(item.clone()),
        None => match recent_movies.iter().find(|m| m.backdrop_path.is_some()) {
            Some(movie) => item_cards(&state, user, &[(PlayableKind::Movie, movie.id)])
                .await?
                .pop(),
            None => None,
        },
    };

    let (continue_reading, recent_books) = books::home_rows(&state, user.id).await?;

    Ok(Json(Home {
        hero,
        continue_watching,
        next_up,
        recent_movies,
        recent_series,
        top_rated_movies,
        continue_reading,
        recent_books,
    }))
}

// ---- Search -----------------------------------------------------------------------------

#[derive(Deserialize, IntoParams)]
pub struct SearchQuery {
    pub q: String,
}

#[derive(Serialize, ToSchema)]
pub struct SearchResults {
    pub movies: Vec<MovieSummary>,
    pub series: Vec<SeriesSummary>,
    pub books: Vec<ShelfItem>,
}

/// Finds movies and series whose title contains `q` (in any fetched language), and books
/// by title or author.
#[utoipa::path(get, path = "/api/search", tag = "library", security(("bearer" = [])),
    params(SearchQuery), responses((status = 200, body = SearchResults)))]
pub async fn search(
    State(state): State<AppState>,
    current: CurrentDevice,
    Query(q): Query<SearchQuery>,
) -> ApiResult<Json<SearchResults>> {
    let needle = q.q.trim();
    if needle.chars().count() < 2 {
        return Ok(Json(SearchResults {
            movies: vec![],
            series: vec![],
            books: vec![],
        }));
    }
    // Matched here, not with LIKE: SQLite only folds ASCII case, so "étoile" missed "Étoile".
    let needle = fold(needle);
    let movie_ids = matching(
        sqlx::query_as(
            "SELECT m.id, m.parsed_title FROM movies m WHERE m.missing_since IS NULL
             UNION ALL
             SELECT m.id, t.title FROM movies m JOIN translations t
               ON t.item_kind = 'movie' AND t.item_id = m.id WHERE m.missing_since IS NULL",
        )
        .fetch_all(&state.db)
        .await?,
        &needle,
    );
    let series_ids = matching(
        sqlx::query_as(
            "SELECT s.id, s.parsed_title FROM series s WHERE s.missing_since IS NULL
             UNION ALL
             SELECT s.id, t.title FROM series s JOIN translations t
               ON t.item_kind = 'series' AND t.item_id = s.id WHERE s.missing_since IS NULL",
        )
        .fetch_all(&state.db)
        .await?,
        &needle,
    );

    let all = BrowseQuery {
        library_id: None,
        sort: SortOrder::Title,
        order: None,
        limit: Some(60),
        offset: None,
        watched: None,
    };
    let movies = library::query_movies(&state, &current.user, &all, Some(&movie_ids))
        .await?
        .items;
    let series = library::query_series(&state, &current.user, &all, Some(&series_ids))
        .await?
        .items;
    let books = books::search(&state, current.user.id, &needle).await?;
    Ok(Json(SearchResults {
        movies,
        series,
        books,
    }))
}

// ---- Track preferences --------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Preferences {
    /// The languages the user understands, ISO 639-2 (`fre`, `eng`…), the one they like
    /// best first (D104). Never empty: by default, the account's language.
    pub spoken_languages: Vec<String>,
    /// For a movie in a language they don't understand: its dub in one of theirs, rather
    /// than the original version with subtitles.
    pub prefer_dub: bool,
    pub subtitle_mode: SubtitleMode,
    /// Unwatched episodes kept for each watchlist series, 1 to 10 (D73).
    pub watchlist_episodes: i64,
}

impl Preferences {
    /// The preferences for one item, made in `original`.
    pub fn general(&self, original: Option<String>) -> crate::playback::GeneralPreferences {
        crate::playback::GeneralPreferences {
            spoken: self.spoken_languages.clone(),
            prefer_dub: self.prefer_dub,
            original,
            subtitle_mode: Some(self.subtitle_mode),
        }
    }
}

#[derive(Debug, Clone, Deserialize, ToSchema)]
pub struct PreferencesUpdate {
    /// At least one; ISO 639-1 or 639-2 codes are accepted. Omitted (apps before 0.9):
    /// unchanged.
    pub spoken_languages: Option<Vec<String>>,
    /// Omitted: unchanged.
    pub prefer_dub: Option<bool>,
    pub subtitle_mode: SubtitleMode,
    /// Omitted: unchanged.
    pub watchlist_episodes: Option<i64>,
}

pub async fn load_preferences(state: &AppState, user_id: i64) -> ApiResult<Preferences> {
    let (spoken, prefer_dub, subtitle_mode, watchlist_episodes, language): (
        String,
        bool,
        SubtitleMode,
        i64,
        String,
    ) = sqlx::query_as(
        "SELECT spoken_languages, prefer_dub, subtitle_mode, watchlist_episodes, language
         FROM users WHERE id = ?",
    )
    .bind(user_id)
    .fetch_one(&state.db)
    .await?;
    let mut spoken_languages: Vec<String> = spoken
        .split(',')
        .filter_map(crate::playback::normalize_language)
        .collect();
    if spoken_languages.is_empty() {
        spoken_languages.extend(crate::playback::normalize_language(&language));
    }
    Ok(Preferences {
        spoken_languages,
        prefer_dub,
        subtitle_mode,
        watchlist_episodes,
    })
}

#[utoipa::path(get, path = "/api/me/preferences", tag = "me", security(("bearer" = [])),
    responses((status = 200, body = Preferences)))]
pub async fn get_preferences(
    State(state): State<AppState>,
    current: CurrentDevice,
) -> ApiResult<Json<Preferences>> {
    Ok(Json(load_preferences(&state, current.user.id).await?))
}

#[utoipa::path(put, path = "/api/me/preferences", tag = "me", security(("bearer" = [])),
    request_body = PreferencesUpdate, responses((status = 200, body = Preferences)))]
pub async fn put_preferences(
    State(state): State<AppState>,
    current: CurrentDevice,
    Json(prefs): Json<PreferencesUpdate>,
) -> ApiResult<Json<Preferences>> {
    if prefs
        .watchlist_episodes
        .is_some_and(|n| !(1..=10).contains(&n))
    {
        return Err(ApiError::bad_request(
            "invalid_count",
            "watchlist_episodes must be between 1 and 10",
        ));
    }
    let mut spoken: Vec<String> = Vec::new();
    for code in prefs.spoken_languages.iter().flatten() {
        let Some(language) = crate::playback::normalize_language(code) else {
            return Err(ApiError::bad_request(
                "invalid_language",
                "languages are ISO 639 codes such as fre or eng",
            ));
        };
        if !spoken.contains(&language) {
            spoken.push(language);
        }
    }
    if prefs.spoken_languages.is_some() && (spoken.is_empty() || spoken.len() > 20) {
        return Err(ApiError::bad_request(
            "invalid_language",
            "between 1 and 20 spoken languages",
        ));
    }
    sqlx::query(
        "UPDATE users SET spoken_languages = COALESCE(?, spoken_languages),
           prefer_dub = COALESCE(?, prefer_dub), subtitle_mode = ?,
           watchlist_episodes = COALESCE(?, watchlist_episodes) WHERE id = ?",
    )
    .bind(prefs.spoken_languages.is_some().then(|| spoken.join(",")))
    .bind(prefs.prefer_dub)
    .bind(prefs.subtitle_mode)
    .bind(prefs.watchlist_episodes)
    .bind(current.user.id)
    .execute(&state.db)
    .await?;
    Ok(Json(load_preferences(&state, current.user.id).await?))
}

/// Lower case without accents, to compare titles the way people type them.
pub(super) fn fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars().flat_map(char::to_lowercase) {
        match c {
            'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' => out.push('a'),
            'ç' => out.push('c'),
            'è' | 'é' | 'ê' | 'ë' => out.push('e'),
            'ì' | 'í' | 'î' | 'ï' => out.push('i'),
            'ñ' => out.push('n'),
            'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' => out.push('o'),
            'ù' | 'ú' | 'û' | 'ü' => out.push('u'),
            'ý' | 'ÿ' => out.push('y'),
            'œ' => out.push_str("oe"),
            'æ' => out.push_str("ae"),
            'ß' => out.push_str("ss"),
            _ => out.push(c),
        }
    }
    out
}

/// Ids of the 30 best titles containing `needle` (already folded): those starting
/// with it first, then the others, each group in title order.
pub(super) fn matching(titles: Vec<(i64, Option<String>)>, needle: &str) -> Vec<i64> {
    let mut found: Vec<(bool, String, i64)> = titles
        .into_iter()
        .filter_map(|(id, title)| {
            let title = fold(&title?);
            title
                .contains(needle)
                .then(|| (!title.starts_with(needle), title, id))
        })
        .collect();
    found.sort();
    let mut ids = Vec::new();
    for (_, _, id) in found {
        if !ids.contains(&id) {
            ids.push(id);
            if ids.len() == 30 {
                break;
            }
        }
    }
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_ignores_case_and_accents() {
        let titles = vec![
            (1, Some("L'Étoile du Nord".to_owned())),
            (2, Some("Amélie".to_owned())),
            (3, Some("Etoile".to_owned())),
            (3, Some("Étoile".to_owned())),
            (4, None),
        ];
        assert_eq!(matching(titles.clone(), &fold("étoile")), vec![3, 1]);
        assert_eq!(matching(titles.clone(), &fold("AMELIE")), vec![2]);
        assert_eq!(matching(titles, &fold("zz")), Vec::<i64>::new());
    }
}
