-- Resolve any historical duplicate open incidents for the same source (keeping the newest id)
UPDATE incidents
SET status = 'resolved', resolved_at = opened_at
WHERE status = 'open'
  AND id NOT IN (
    SELECT MAX(id) FROM incidents WHERE status = 'open' GROUP BY source
  );

-- Enforce at most one open incident per source and speed up open-incident lookups
CREATE UNIQUE INDEX IF NOT EXISTS idx_incidents_open_source
  ON incidents (source)
  WHERE status = 'open';

-- Drop redundant prefix index covered by idx_vps_node_time_id (node_id, created_at DESC, id DESC)
DROP INDEX IF EXISTS idx_vps_node_time;
