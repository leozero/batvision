-- Child columns of foreign keys that no index led with: every lookup by them, and every
-- ON DELETE CASCADE from their parent, scanned the whole table. Scans delete each file's
-- subtitles, and deleting a library cascades through all of these in one transaction.
CREATE INDEX subtitle_files_media_file ON subtitle_files (media_file_id);
CREATE INDEX episodes_season ON episodes (season_id);
CREATE INDEX version_choices_media_file ON version_choices (media_file_id);
CREATE INDEX variant_requests_device ON variant_requests (device_id);
CREATE INDEX recovery_codes_user ON recovery_codes (user_id);
CREATE INDEX devices_user ON devices (user_id);
CREATE INDEX movies_library ON movies (library_id);
CREATE INDEX series_library ON series (library_id);
CREATE INDEX series_subscriptions_series ON series_subscriptions (series_id);
CREATE INDEX series_subscriptions_user ON series_subscriptions (user_id);
CREATE INDEX manual_downloads_user ON manual_downloads (user_id);
CREATE INDEX watchlist_movie ON watchlist (movie_id);
CREATE INDEX watchlist_series_series ON watchlist_series (series_id);
CREATE INDEX series_track_preferences_series ON series_track_preferences (series_id);
CREATE INDEX movie_track_preferences_movie ON movie_track_preferences (movie_id);
