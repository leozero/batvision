-- Books: comics and manga (CBZ) and ebooks (EPUB) (D130).

-- A third kind of library. SQLite can't change a CHECK, and rebuilding the table would
-- cascade to every movie and series (foreign keys stay on in a migration's transaction):
-- the column is replaced instead.
ALTER TABLE libraries ADD COLUMN new_kind TEXT NOT NULL DEFAULT 'movies'
    CHECK (new_kind IN ('movies', 'series', 'books'));
UPDATE libraries SET new_kind = kind;
ALTER TABLE libraries DROP COLUMN kind;
ALTER TABLE libraries RENAME COLUMN new_kind TO kind;

-- A folder holding several books: the volumes of a manga, a comic's issues, a saga.
CREATE TABLE book_series (
    id              INTEGER PRIMARY KEY,
    library_id      INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    -- The folder, relative to the media root.
    source_path     TEXT    NOT NULL UNIQUE,
    title           TEXT    NOT NULL,
    added_at        INTEGER NOT NULL,
    missing_since   INTEGER
);

-- One file, one book.
CREATE TABLE books (
    id              INTEGER PRIMARY KEY,
    library_id      INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    -- NULL for a book alone in its folder, or at the library's root.
    series_id       INTEGER REFERENCES book_series(id) ON DELETE SET NULL,
    path            TEXT    NOT NULL UNIQUE,
    format          TEXT    NOT NULL CHECK (format IN ('cbz', 'epub')),
    title           TEXT    NOT NULL,
    -- A comic's own title, from its ComicInfo.xml ("The Black Swordsman").
    subtitle        TEXT,
    -- Volume or issue number (10.5 exists).
    number          REAL,
    author          TEXT,
    summary         TEXT,
    language        TEXT,
    year            INTEGER,
    -- What the file says; a reader's own choice is in the user tables below.
    right_to_left   INTEGER NOT NULL DEFAULT 0,
    -- Pages of a CBZ, documents of an EPUB.
    section_count   INTEGER,
    -- CBZ: [[width, height], …], to lay out double pages before they load.
    -- EPUB: the size of each document, to tell how far in the book a chapter is.
    sections_json   TEXT,
    size_bytes      INTEGER NOT NULL,
    modified_at     INTEGER NOT NULL,
    -- Version of the code that read the file, 0 until then: a better one reads it again.
    analysis        INTEGER NOT NULL DEFAULT 0,
    -- Why the file can't be read (damaged, DRM).
    error           TEXT,
    added_at        INTEGER NOT NULL,
    missing_since   INTEGER
);
CREATE INDEX books_series ON books (series_id);
CREATE INDEX books_library ON books (library_id);

CREATE TABLE user_book_data (
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    book_id         INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    -- Page of a CBZ, document of an EPUB, and how far in that document (0 to 1): a page
    -- number wouldn't survive another screen or text size.
    section         INTEGER NOT NULL DEFAULT 0,
    section_progress REAL   NOT NULL DEFAULT 0,
    -- How far in the book, 0 to 1. Back to 0 once finished, as for videos.
    progress        REAL    NOT NULL DEFAULT 0,
    read            INTEGER NOT NULL DEFAULT 0,
    -- Reading direction picked for a book without a series.
    right_to_left   INTEGER,
    last_read_at    INTEGER,
    PRIMARY KEY (user_id, book_id)
);
CREATE INDEX user_book_data_recent ON user_book_data (user_id, last_read_at);

-- Reading direction picked in a volume: it goes for the whole series.
CREATE TABLE user_book_series_data (
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    series_id       INTEGER NOT NULL REFERENCES book_series(id) ON DELETE CASCADE,
    right_to_left   INTEGER NOT NULL,
    PRIMARY KEY (user_id, series_id)
);
