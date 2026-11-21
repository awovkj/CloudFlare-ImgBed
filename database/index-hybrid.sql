-- Enable hybrid coverage on a newly initialized, empty dedicated index.
--
-- This file does not read KV or import historical rows. Repeat execution is
-- idempotent only while hybrid mode is already active. A full/empty index
-- that has receipts, index rows, tombstones or an interrupted migration is
-- rejected by a short-lived CHECK guard before readiness can be published.

CREATE TABLE IF NOT EXISTS index_hybrid_state (
    id            TEXT PRIMARY KEY NOT NULL,
    enabled       INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    activated_at  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS index_hybrid_tombstones (
    id          TEXT PRIMARY KEY NOT NULL,
    removed_at  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

INSERT OR IGNORE INTO index_hybrid_state (id, enabled, activated_at)
VALUES ('file_index', 0, 0);

CREATE TABLE IF NOT EXISTS index_hybrid_activation_guard (
    ok INTEGER NOT NULL CHECK (ok = 1)
);
DELETE FROM index_hybrid_activation_guard;

INSERT INTO index_hybrid_activation_guard (ok)
SELECT CASE WHEN
    (
        EXISTS (
            SELECT 1
            FROM index_hybrid_state AS hybrid
            JOIN index_state AS state ON state.id = hybrid.id
            WHERE hybrid.id = 'file_index'
              AND hybrid.enabled = 1
              AND state.ready = 1
              AND state.schema_version = 2
        )
        AND NOT EXISTS (
            SELECT 1
            FROM index_worker_rebuild_state
            WHERE phase <> 'complete'
        )
        AND NOT EXISTS (
            SELECT 1
            FROM index_migration_state
            WHERE phase NOT IN ('', 'idle', 'complete')
        )
    )
    OR (
        EXISTS (
            SELECT 1
            FROM index_state AS state
            JOIN index_hybrid_state AS hybrid ON hybrid.id = state.id
            WHERE state.id = 'file_index'
              AND hybrid.enabled = 0
              AND state.schema_version = 2
              AND state.ready = 0
              AND state.total_count = 0
        )
        AND NOT EXISTS (SELECT 1 FROM file_index)
        AND NOT EXISTS (SELECT 1 FROM index_hybrid_tombstones)
        AND NOT EXISTS (SELECT 1 FROM index_applied_ops)
        AND NOT EXISTS (SELECT 1 FROM index_totals WHERE total_count <> 0)
        AND NOT EXISTS (SELECT 1 FROM index_directory_stats)
        AND NOT EXISTS (SELECT 1 FROM index_directory_access_stats)
        AND NOT EXISTS (SELECT 1 FROM index_extension_stats)
        AND NOT EXISTS (SELECT 1 FROM index_channel_stats)
        AND NOT EXISTS (SELECT 1 FROM index_list_type_stats)
        AND NOT EXISTS (
            SELECT 1
            FROM index_worker_rebuild_state
            WHERE phase <> 'complete'
        )
        AND NOT EXISTS (
            SELECT 1
            FROM index_migration_state
            WHERE phase NOT IN ('', 'idle', 'complete')
        )
    )
THEN 1 ELSE 0 END;

UPDATE index_hybrid_state
SET enabled = 1,
    activated_at = CASE
        WHEN enabled = 1 AND activated_at > 0 THEN activated_at
        ELSE CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
    END
WHERE id = 'file_index';

UPDATE index_state
SET ready = 1,
    last_updated = CASE
        WHEN ready = 1 THEN last_updated
        ELSE CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
    END
WHERE id = 'file_index';

DROP TABLE index_hybrid_activation_guard;
