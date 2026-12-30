use std::{path::Path, str::FromStr, time::Duration};

use sqlx::{
    SqlitePool,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};

pub type Db = SqlitePool;

/// Opens (creating if needed) the database in `data_dir` and applies migrations.
pub async fn open(data_dir: &Path) -> anyhow::Result<Db> {
    let options = SqliteConnectOptions::new()
        .filename(data_dir.join("batvision.db"))
        .create_if_missing(true);
    connect(options).await
}

/// In-memory database, for tests.
pub async fn open_in_memory() -> anyhow::Result<Db> {
    // A single connection: each in-memory connection would otherwise be its own database.
    let options = SqliteConnectOptions::from_str("sqlite::memory:")?;
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options.foreign_keys(true))
        .await?;
    sqlx::migrate!().run(&pool).await?;
    Ok(pool)
}

async fn connect(options: SqliteConnectOptions) -> anyhow::Result<Db> {
    let options = options
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(5));
    let pool = SqlitePoolOptions::new()
        .max_connections(8)
        .connect_with(options)
        .await?;
    sqlx::migrate!().run(&pool).await?;
    Ok(pool)
}

/// Current time as Unix seconds.
pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use std::borrow::Cow;

    use sqlx::migrate::Migrator;

    use super::*;

    /// The books migration replaces `libraries.kind`: done by rebuilding the table, it
    /// would take every movie and series with it.
    #[tokio::test]
    async fn the_books_migration_keeps_existing_libraries() {
        let options = SqliteConnectOptions::from_str("sqlite::memory:").unwrap();
        let db = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options.foreign_keys(true))
            .await
            .unwrap();
        let all = sqlx::migrate!();
        let before = Migrator {
            migrations: Cow::Owned(all.iter().filter(|m| m.version < 22).cloned().collect()),
            ..Migrator::DEFAULT
        };
        before.run(&db).await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO libraries (id, name, kind, path, created_at)
               VALUES (1, 'Films', 'movies', 'Movies', 1), (2, 'Séries', 'series', 'Shows', 1);
             INSERT INTO movies (library_id, source_path, parsed_title, added_at)
               VALUES (1, 'Movies/Heat', 'Heat', 1);
             INSERT INTO series (library_id, source_path, parsed_title, added_at)
               VALUES (2, 'Shows/Dark', 'Dark', 1);
             INSERT INTO users (id, username, password_hash, role, created_at)
               VALUES (1, 'alice', 'x', 'user', 1);
             INSERT INTO devices (id, user_id, name, platform, token_hash, created_at, last_seen_at)
               VALUES (1, 1, 'Phone', 'android', 'x', 1, 1);
             INSERT INTO manual_downloads (user_id, device_id, item_kind, item_id, created_at)
               VALUES (1, 1, 'movie', 1, 1);
             INSERT INTO device_downloads (device_id, item_kind, item_id, profile, downloaded_at)
               VALUES (1, 'movie', 1, 'mobile', 1);",
        )
        .execute(&db)
        .await
        .unwrap();
        all.run(&db).await.unwrap();
        let kinds: Vec<String> = sqlx::query_scalar("SELECT kind FROM libraries ORDER BY id")
            .fetch_all(&db)
            .await
            .unwrap();
        assert_eq!(kinds, ["movies", "series"]);
        let items: i64 = sqlx::query_scalar(
            "SELECT (SELECT COUNT(*) FROM movies) + (SELECT COUNT(*) FROM series)",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(items, 2);
        // Rebuilt for books (0023).
        let downloads: i64 = sqlx::query_scalar(
            "SELECT (SELECT COUNT(*) FROM manual_downloads) + (SELECT COUNT(*) FROM device_downloads)",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(downloads, 2);
    }
}
