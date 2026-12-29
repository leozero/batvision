-- Books kept on a phone or a tablet (D132). SQLite can't change a CHECK: both tables are
-- rebuilt. Nothing refers to them, so nothing goes with the old ones.
CREATE TABLE new_manual_downloads (
    id              INTEGER PRIMARY KEY,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id       INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    item_kind       TEXT    NOT NULL CHECK (item_kind IN ('movie', 'episode', 'book')),
    item_id         INTEGER NOT NULL,
    profile         TEXT CHECK (profile IN ('max', 'mobile', 'saver')),
    audio_language  TEXT,
    created_at      INTEGER NOT NULL,
    UNIQUE (device_id, item_kind, item_id)
);
INSERT INTO new_manual_downloads
    SELECT id, user_id, device_id, item_kind, item_id, profile, audio_language, created_at
    FROM manual_downloads;
DROP TABLE manual_downloads;
ALTER TABLE new_manual_downloads RENAME TO manual_downloads;
CREATE INDEX manual_downloads_user ON manual_downloads (user_id);

CREATE TABLE new_device_downloads (
    device_id       INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    item_kind       TEXT    NOT NULL CHECK (item_kind IN ('movie', 'episode', 'book')),
    item_id         INTEGER NOT NULL,
    profile         TEXT    NOT NULL,
    size_bytes      INTEGER,
    downloaded_at   INTEGER NOT NULL,
    -- Which file it was, for a book: replaced on the server, it downloads again.
    content_id      TEXT,
    PRIMARY KEY (device_id, item_kind, item_id)
);
INSERT INTO new_device_downloads
    SELECT device_id, item_kind, item_id, profile, size_bytes, downloaded_at, NULL
    FROM device_downloads;
DROP TABLE device_downloads;
ALTER TABLE new_device_downloads RENAME TO device_downloads;
