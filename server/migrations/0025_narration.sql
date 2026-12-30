-- Comics read aloud (D134): one MP3 per book in data/narration, made a few pages at a time.
CREATE TABLE narrations (
    book_id         INTEGER PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    -- The file it was made from: a replaced one starts over.
    size_bytes      INTEGER NOT NULL,
    modified_at     INTEGER NOT NULL,
    -- waiting: in the queue, in the order of `position`; paused: stopped by an
    -- administrator, goes on where it was.
    state           TEXT    NOT NULL CHECK (state IN ('waiting', 'paused', 'ready', 'failed')),
    position        INTEGER NOT NULL DEFAULT 0,
    pages_done      INTEGER NOT NULL DEFAULT 0,
    -- Length of the MP3 up to there: what a crash wrote past it is cut.
    audio_bytes     INTEGER NOT NULL DEFAULT 0,
    error           TEXT,
    updated_at      INTEGER NOT NULL
);

-- What is on each page, in reading order. Boxes are [left, top, width, height], 0 to 1.
CREATE TABLE narration_pages (
    book_id         INTEGER NOT NULL REFERENCES narrations(book_id) ON DELETE CASCADE,
    page            INTEGER NOT NULL,
    -- {"panels": [box, …], "lines": [{"panel", "box", "text", "start", "end"}, …]}, where
    -- start and end are bytes of the MP3.
    content_json    TEXT    NOT NULL,
    PRIMARY KEY (book_id, page)
) WITHOUT ROWID;
