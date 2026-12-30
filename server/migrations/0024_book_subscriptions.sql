-- A series of books kept on one device: the next X unread volumes (D133). Apart from
-- series_subscriptions, whose series are TV shows.
CREATE TABLE book_subscriptions (
    id              INTEGER PRIMARY KEY,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id       INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    series_id       INTEGER NOT NULL REFERENCES book_series(id) ON DELETE CASCADE,
    -- How many unread volumes to keep. NULL = all the next ones.
    count           INTEGER,
    created_at      INTEGER NOT NULL,
    UNIQUE (device_id, series_id)
);
CREATE INDEX book_subscriptions_series ON book_subscriptions (series_id);
CREATE INDEX book_subscriptions_user ON book_subscriptions (user_id);
