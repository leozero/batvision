-- Small facts the server keeps about itself between starts.
-- `reset_admin`: the BATVISION_RESET_ADMIN value last applied, so a variable left set
-- doesn't reset the account again at every restart.
CREATE TABLE server_state (
    key     TEXT PRIMARY KEY,
    value   TEXT NOT NULL
);
