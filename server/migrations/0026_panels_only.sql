-- Comics are no longer read aloud, only panel by panel (D136): the panels found stay, the
-- texts and the sound go. The MP3 files, in data/narration, are of no more use.
ALTER TABLE narrations RENAME TO book_panels;
ALTER TABLE book_panels DROP COLUMN audio_bytes;

-- A page's panels in reading order: [[left, top, width, height], …], 0 to 1.
CREATE TABLE panel_pages (
    book_id         INTEGER NOT NULL REFERENCES book_panels(book_id) ON DELETE CASCADE,
    page            INTEGER NOT NULL,
    panels_json     TEXT    NOT NULL,
    PRIMARY KEY (book_id, page)
) WITHOUT ROWID;
INSERT INTO panel_pages (book_id, page, panels_json)
SELECT book_id, page, json_extract(content_json, '$.panels') FROM narration_pages;
DROP TABLE narration_pages;
