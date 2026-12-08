-- Persist per-source consecutive healthy/unhealthy counters for incident debouncing
CREATE TABLE IF NOT EXISTS incident_state (
  source TEXT PRIMARY KEY,
  consecutive_bad INTEGER NOT NULL DEFAULT 0,
  consecutive_good INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
