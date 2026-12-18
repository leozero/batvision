-- A player left open on one device must not overwrite a watch made since on another (D129).
-- The device that last wrote an item's playback state.
ALTER TABLE user_item_data ADD COLUMN updated_by_device INTEGER;

-- When a device last opened an item's player, and where it stood when its reports
-- were first held back because another device had watched the item since.
CREATE TABLE playback_opens (
    device_id       INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    item_kind       TEXT    NOT NULL CHECK (item_kind IN ('movie', 'episode')),
    item_id         INTEGER NOT NULL,
    opened_at       INTEGER NOT NULL,
    held_from_ms    INTEGER,
    PRIMARY KEY (device_id, item_kind, item_id)
);
