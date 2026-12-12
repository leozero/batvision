-- What the library pages and the download plan read from a file's analysis, kept beside
-- the ffprobe JSON so that they don't parse it on every request (D123). Written with
-- probe_json by `scanner::store_probe`, and cleared with it when the file changes.
-- `audio_languages` (a JSON array of ISO 639-2 codes, normalized, without repeats) is set
-- for every analyzed file, '[]' if the JSON can't be read: NULL with a probe_json means
-- the facts are still to be extracted, which the server does at startup.
ALTER TABLE media_files ADD COLUMN video_codec TEXT;
ALTER TABLE media_files ADD COLUMN width INTEGER;
ALTER TABLE media_files ADD COLUMN height INTEGER;
ALTER TABLE media_files ADD COLUMN hdr INTEGER NOT NULL DEFAULT 0;
ALTER TABLE media_files ADD COLUMN audio_languages TEXT;
