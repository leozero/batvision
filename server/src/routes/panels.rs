//! Comics panel by panel (D136): the batches an administrator starts, and what readers get.

use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::books::load_book;
use crate::{
    AppState,
    auth::{Admin, CurrentDevice},
    error::{ApiError, ApiResult},
    library::panels::{Area, Counts, PanelsInProgress, PanelsProblem, PanelsSeries},
};

// ---- Administration -----------------------------------------------------------------------

#[derive(Serialize, ToSchema)]
pub struct PanelsOverview {
    /// Whether this server has a panel finder (`BATVISION_PANELS_URL`).
    pub available: bool,
    pub problem: Option<PanelsProblem>,
    /// Comics that can be read panel by panel, once prepared.
    pub books: i64,
    pub ready: i64,
    pub failed: i64,
    /// In the queue, the one in progress included.
    pub waiting: i64,
    pub current: Option<PanelsInProgress>,
    pub series: Vec<PanelsSeries>,
}

#[utoipa::path(get, path = "/api/admin/panels", tag = "admin", security(("bearer" = [])),
    responses((status = 200, body = PanelsOverview)))]
pub async fn panels_overview(
    State(state): State<AppState>,
    _: Admin,
) -> ApiResult<Json<PanelsOverview>> {
    let finder = &state.panels;
    let Counts {
        books,
        ready,
        failed,
        waiting,
    } = finder.counts().await?;
    Ok(Json(PanelsOverview {
        available: finder.available(),
        problem: finder.problem().await,
        books,
        ready,
        failed,
        waiting,
        current: finder.in_progress().await?,
        series: finder.series().await?,
    }))
}

#[derive(Deserialize, ToSchema)]
pub struct FindPanels {
    /// How many comics to add to the queue, the series being read first; all those left
    /// when absent.
    pub count: Option<i64>,
    /// Only the volumes of this series.
    pub series_id: Option<i64>,
}

#[derive(Serialize, ToSchema)]
pub struct PanelsQueued {
    pub queued: i64,
}

/// Has the panels of comics found in the background, one comic at a time.
#[utoipa::path(post, path = "/api/admin/panels/generate", tag = "admin",
    security(("bearer" = [])), request_body = FindPanels,
    responses((status = 200, body = PanelsQueued),
        (status = 409, body = crate::error::ErrorBody)))]
pub async fn find_panels(
    State(state): State<AppState>,
    _: Admin,
    Json(req): Json<FindPanels>,
) -> ApiResult<Json<PanelsQueued>> {
    if !state.panels.available() {
        return Err(ApiError::conflict(
            "no_panel_finder",
            "this server has no panel finder",
        ));
    }
    let queued = state.panels.queue(req.count, req.series_id).await?;
    Ok(Json(PanelsQueued {
        queued: queued as i64,
    }))
}

/// Empties the queue. What is done of the comic in progress is kept.
#[utoipa::path(delete, path = "/api/admin/panels/queue", tag = "admin",
    security(("bearer" = [])), responses((status = 204)))]
pub async fn stop_panels(State(state): State<AppState>, _: Admin) -> ApiResult<StatusCode> {
    state.panels.stop().await?;
    Ok(StatusCode::NO_CONTENT)
}

// ---- Readers ------------------------------------------------------------------------------

#[derive(Serialize, ToSchema)]
pub struct BookPanels {
    /// The panels of each page in reading order, as [left, top, width, height] from 0 to 1
    /// of the page. From the first page; shorter than the book while it is being prepared.
    #[schema(value_type = Vec<Vec<Vec<f64>>>)]
    pub pages: Vec<Vec<Area>>,
}

/// A comic's panels, page by page.
#[utoipa::path(get, path = "/api/books/{id}/panels", tag = "books", security(("bearer" = [])),
    params(("id" = i64, Path)),
    responses((status = 200, body = BookPanels),
        (status = 404, body = crate::error::ErrorBody)))]
pub async fn book_panels(
    State(state): State<AppState>,
    current: CurrentDevice,
    Path(id): Path<i64>,
) -> ApiResult<Json<BookPanels>> {
    load_book(&state, current.user.id, id).await?;
    if state.panels.done(id).await? == 0 {
        return Err(ApiError::NotFound);
    }
    Ok(Json(BookPanels {
        pages: state.panels.pages(id).await?,
    }))
}
