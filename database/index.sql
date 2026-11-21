-- Dedicated D1 index for CloudFlare-ImgBed.
--
-- File metadata remains in KV. This table intentionally stores only the
-- columns needed for listings, search, filtering and directory navigation.
CREATE TABLE IF NOT EXISTS file_index (
    id             TEXT PRIMARY KEY NOT NULL,
    name           TEXT NOT NULL DEFAULT '',
    dir            TEXT NOT NULL DEFAULT '',
    mime           TEXT NOT NULL DEFAULT '',
    extension      TEXT NOT NULL DEFAULT 'unknown',
    size_bytes     INTEGER NOT NULL DEFAULT 0,
    file_size_mb   REAL NOT NULL DEFAULT 0,
    channel        TEXT NOT NULL DEFAULT '',
    channel_name   TEXT NOT NULL DEFAULT '',
    list_type      TEXT NOT NULL DEFAULT '',
    label          TEXT NOT NULL DEFAULT '',
    tags           TEXT NOT NULL DEFAULT '[]',
    tags_lower     TEXT NOT NULL DEFAULT '[]',
    search_text    TEXT NOT NULL DEFAULT '',
    width          INTEGER,
    height         INTEGER,
    is_chunked     INTEGER NOT NULL DEFAULT 0,
    ts             INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_fi_dir_ts
    ON file_index(dir, ts DESC);
CREATE INDEX IF NOT EXISTS idx_fi_ts
    ON file_index(ts DESC);
CREATE INDEX IF NOT EXISTS idx_fi_channel
    ON file_index(channel);
CREATE INDEX IF NOT EXISTS idx_fi_channel_name
    ON file_index(channel_name);
-- Companion matching preserves case-insensitive lyrics/cover/subtitle IDs.
-- Without this expression index every bounded IN query scans all files.
CREATE INDEX IF NOT EXISTS idx_fi_id_lower
    ON file_index(lower(id));

-- `ready = 0` prevents a partially migrated table from being served.
CREATE TABLE IF NOT EXISTS index_state (
    id              TEXT PRIMARY KEY NOT NULL,
    schema_version  INTEGER NOT NULL DEFAULT 2,
    ready           INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1)),
    last_updated    INTEGER NOT NULL DEFAULT 0,
    source_updated  INTEGER NOT NULL DEFAULT 0,
    total_count     INTEGER NOT NULL DEFAULT 0
);

-- Hybrid coverage keeps the completed KV index as the legacy base while D1
-- stores only new or changed files. `ready` still means that online D1
-- mutations may commit; `enabled` selects the reader's coverage strategy.
CREATE TABLE IF NOT EXISTS index_hybrid_state (
    id            TEXT PRIMARY KEY NOT NULL,
    enabled       INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
    activated_at  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Deleting an ID that exists only in the legacy KV base produces no
-- file_index DELETE row. These durable tombstones let that removal override
-- the base without importing historical metadata into D1.
CREATE TABLE IF NOT EXISTS index_hybrid_tombstones (
    id          TEXT PRIMARY KEY NOT NULL,
    removed_at  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Preserve the prior ready marker while aggregate snapshots are rebuilt.
-- If this file is interrupted, readers stay on KV and a rerun resumes safely.
CREATE TABLE IF NOT EXISTS index_schema_guard (
    id              TEXT PRIMARY KEY NOT NULL,
    previous_ready  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Keep the aggregate revision monotonic across a full rebuild. Reusing a
-- revision from an older snapshot could let an isolate-local filtered-count
-- cache return rows from before the rebuild.
CREATE TABLE IF NOT EXISTS index_rebuild_guard (
    id                 TEXT PRIMARY KEY NOT NULL,
    previous_revision  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Durable progress for a potentially multi-day bulk import. The live
-- file_index rows and this checkpoint are preserved across interrupted runs;
-- migration never clears the target just because a daily quota boundary was
-- reached.
CREATE TABLE IF NOT EXISTS index_migration_state (
    id            TEXT PRIMARY KEY NOT NULL,
    phase         TEXT NOT NULL DEFAULT 'idle',
    next_offset   INTEGER NOT NULL DEFAULT 0,
    total_files   INTEGER NOT NULL DEFAULT 0,
    source_updated INTEGER NOT NULL DEFAULT 0,
    started_at    INTEGER NOT NULL DEFAULT 0,
    updated_at    INTEGER NOT NULL DEFAULT 0,
    completed_at  INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Independent from the CLI migration checkpoint. Management rebuilds advance
-- bounded pages through later requests / hourly Cron without clearing again.
CREATE TABLE IF NOT EXISTS index_worker_rebuild_state (
    id TEXT PRIMARY KEY NOT NULL,
    job_id TEXT NOT NULL,
    phase TEXT NOT NULL CHECK (phase IN ('clear', 'import', 'publish', 'complete')),
    source_cursor TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 0,
    scanned_count INTEGER NOT NULL DEFAULT 0,
    written_count INTEGER NOT NULL DEFAULT 0,
    deleted_count INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    completed_at INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Small aggregate tables keep normal directory browsing and management
-- statistics from scanning the full file_index. Triggers below maintain them
-- for every direct write, queued operation, rebuild and metadata repair.
CREATE TABLE IF NOT EXISTS index_totals (
    id             TEXT PRIMARY KEY NOT NULL,
    total_count    INTEGER NOT NULL DEFAULT 0,
    total_size_mb  REAL NOT NULL DEFAULT 0,
    revision       INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS index_directory_stats (
    dir             TEXT PRIMARY KEY NOT NULL,
    file_count      INTEGER NOT NULL DEFAULT 0,
    total_size_mb   REAL NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS index_directory_access_stats (
    dir             TEXT NOT NULL DEFAULT '',
    access_key      TEXT NOT NULL CHECK (access_key IN ('normal', 'blocked')),
    file_count      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (dir, access_key)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS index_extension_stats (
    extension       TEXT PRIMARY KEY NOT NULL,
    file_count      INTEGER NOT NULL DEFAULT 0,
    total_size_mb   REAL NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS index_channel_stats (
    channel         TEXT NOT NULL DEFAULT '',
    channel_name    TEXT NOT NULL DEFAULT '',
    file_count      INTEGER NOT NULL DEFAULT 0,
    total_size_mb   REAL NOT NULL DEFAULT 0,
    PRIMARY KEY (channel, channel_name)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS index_list_type_stats (
    list_type       TEXT NOT NULL DEFAULT '',
    label           TEXT NOT NULL DEFAULT '',
    file_count      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (list_type, label)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS index_applied_ops (
    operation_id TEXT PRIMARY KEY NOT NULL,
    applied_at   INTEGER NOT NULL DEFAULT 0
);

-- Online operations advance a separate, durable revision even when their
-- DELETE matches no row. Metadata reconciliation checks this revision inside
-- its DML transaction so a stale KV page cannot undo a concurrent mutation.
-- Repair writes and receipt pruning deliberately do not advance it.
CREATE TABLE IF NOT EXISTS index_mutation_state (
    id       TEXT PRIMARY KEY NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Durable accounting for tiered-storage transfers. The source R2 object is
-- deleted only after the transfer ledger reaches a recoverable state.
CREATE TABLE IF NOT EXISTS cfbed_archive_objects (
    id                    TEXT PRIMARY KEY NOT NULL,
    size_bytes            INTEGER NOT NULL CHECK(size_bytes >= 0),
    archived_at           INTEGER NOT NULL,
    source_deleted_at     INTEGER,
    transfer_state        TEXT NOT NULL DEFAULT '',
    transfer_next_chunk   INTEGER NOT NULL DEFAULT 0,
    transfer_manifest     TEXT NOT NULL DEFAULT '[]',
    updated_at            INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_archive_source_deleted
    ON cfbed_archive_objects(source_deleted_at);
CREATE INDEX IF NOT EXISTS idx_archive_transfer_state
    ON cfbed_archive_objects(transfer_state);

INSERT OR IGNORE INTO index_state
    (id, schema_version, ready, last_updated, source_updated, total_count)
VALUES
    ('file_index', 2, 0, 0, 0, 0);

INSERT OR IGNORE INTO index_hybrid_state (id, enabled, activated_at)
VALUES ('file_index', 0, 0);

INSERT OR IGNORE INTO index_totals
    (id, total_count, total_size_mb, revision)
VALUES
    ('file_index', 0, 0, 0);

INSERT OR IGNORE INTO index_mutation_state (id, revision)
VALUES ('file_index', 0);

DROP TRIGGER IF EXISTS index_applied_ops_after_insert;
DROP TRIGGER IF EXISTS index_state_after_ready_change;

CREATE TRIGGER index_applied_ops_after_insert
AFTER INSERT ON index_applied_ops
WHEN (
    SELECT ready = 1 AND schema_version = 2
    FROM index_state
    WHERE id = 'file_index'
)
BEGIN
    UPDATE index_mutation_state
    SET revision = revision + 1
    WHERE id = 'file_index';
END;

-- A pause followed by a rebuild/publication must also invalidate a repair
-- page that was read before the pause, even if no online operation ran.
CREATE TRIGGER index_state_after_ready_change
AFTER UPDATE OF ready, schema_version ON index_state
WHEN NEW.ready <> OLD.ready OR NEW.schema_version <> OLD.schema_version
BEGIN
    UPDATE index_mutation_state
    SET revision = revision + 1
    WHERE id = 'file_index';
END;

INSERT OR IGNORE INTO index_schema_guard (id, previous_ready)
SELECT id, ready
FROM index_state
WHERE id = 'file_index';

INSERT OR IGNORE INTO index_rebuild_guard (id, previous_revision)
SELECT 'file_index', COALESCE((
    SELECT revision
    FROM index_totals
    WHERE id = 'file_index'
), 0);

UPDATE index_state
SET ready = 0
WHERE id = 'file_index';

-- Recreate rather than merely CREATE IF NOT EXISTS so schema updates remain
-- deterministic when this file is safely reapplied to an older database.
DROP TRIGGER IF EXISTS file_index_after_insert;
DROP TRIGGER IF EXISTS file_index_after_delete;
DROP TRIGGER IF EXISTS file_index_after_update;

CREATE TRIGGER file_index_after_insert
AFTER INSERT ON file_index
WHEN (
    SELECT ready
    FROM index_state
    WHERE id = 'file_index'
) = 1
BEGIN
    DELETE FROM index_hybrid_tombstones WHERE id = NEW.id;

    INSERT INTO index_totals (id, total_count, total_size_mb, revision)
    VALUES ('file_index', 1, NEW.file_size_mb, 1)
    ON CONFLICT(id) DO UPDATE SET
        total_count = total_count + 1,
        total_size_mb = total_size_mb + excluded.total_size_mb,
        revision = revision + 1;

    INSERT INTO index_directory_stats (dir, file_count, total_size_mb)
    VALUES (NEW.dir, 1, NEW.file_size_mb)
    ON CONFLICT(dir) DO UPDATE SET
        file_count = file_count + 1,
        total_size_mb = total_size_mb + excluded.total_size_mb;

    INSERT INTO index_directory_access_stats (dir, access_key, file_count)
    VALUES (
        NEW.dir,
        CASE
            WHEN NEW.list_type = 'Block' OR
                 (NEW.label = 'adult' AND NEW.list_type <> 'White')
            THEN 'blocked'
            ELSE 'normal'
        END,
        1
    )
    ON CONFLICT(dir, access_key) DO UPDATE SET
        file_count = file_count + 1;

    INSERT INTO index_extension_stats (extension, file_count, total_size_mb)
    VALUES (NEW.extension, 1, NEW.file_size_mb)
    ON CONFLICT(extension) DO UPDATE SET
        file_count = file_count + 1,
        total_size_mb = total_size_mb + excluded.total_size_mb;

    INSERT INTO index_channel_stats
        (channel, channel_name, file_count, total_size_mb)
    VALUES (NEW.channel, NEW.channel_name, 1, NEW.file_size_mb)
    ON CONFLICT(channel, channel_name) DO UPDATE SET
        file_count = file_count + 1,
        total_size_mb = total_size_mb + excluded.total_size_mb;

    INSERT INTO index_list_type_stats (list_type, label, file_count)
    VALUES (NEW.list_type, NEW.label, 1)
    ON CONFLICT(list_type, label) DO UPDATE SET
        file_count = file_count + 1;

    UPDATE index_state
    SET total_count = (SELECT total_count FROM index_totals WHERE id = 'file_index'),
        last_updated = MAX(last_updated,
            CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
    WHERE id = 'file_index';
END;

CREATE TRIGGER file_index_after_delete
AFTER DELETE ON file_index
WHEN (
    SELECT ready
    FROM index_state
    WHERE id = 'file_index'
) = 1
BEGIN
    INSERT INTO index_hybrid_tombstones (id, removed_at)
    SELECT OLD.id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
    WHERE EXISTS (
        SELECT 1
        FROM index_hybrid_state
        WHERE id = 'file_index' AND enabled = 1
    )
    ON CONFLICT(id) DO NOTHING;

    UPDATE index_totals
    SET total_count = total_count - 1,
        total_size_mb = total_size_mb - OLD.file_size_mb,
        revision = revision + 1
    WHERE id = 'file_index';

    UPDATE index_directory_stats
    SET file_count = file_count - 1,
        total_size_mb = total_size_mb - OLD.file_size_mb
    WHERE dir = OLD.dir;

    UPDATE index_directory_access_stats
    SET file_count = file_count - 1
    WHERE dir = OLD.dir
      AND access_key = CASE
            WHEN OLD.list_type = 'Block' OR
                 (OLD.label = 'adult' AND OLD.list_type <> 'White')
            THEN 'blocked'
            ELSE 'normal'
          END;

    UPDATE index_extension_stats
    SET file_count = file_count - 1,
        total_size_mb = total_size_mb - OLD.file_size_mb
    WHERE extension = OLD.extension;

    UPDATE index_channel_stats
    SET file_count = file_count - 1,
        total_size_mb = total_size_mb - OLD.file_size_mb
    WHERE channel = OLD.channel AND channel_name = OLD.channel_name;

    UPDATE index_list_type_stats
    SET file_count = file_count - 1
    WHERE list_type = OLD.list_type AND label = OLD.label;

    UPDATE index_state
    SET total_count = (SELECT total_count FROM index_totals WHERE id = 'file_index'),
        last_updated = MAX(last_updated,
            CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
    WHERE id = 'file_index';
END;

CREATE TRIGGER file_index_after_update
AFTER UPDATE ON file_index
WHEN (
    SELECT ready
    FROM index_state
    WHERE id = 'file_index'
) = 1
BEGIN
    DELETE FROM index_hybrid_tombstones WHERE id = NEW.id;

    UPDATE index_totals
    SET total_size_mb = total_size_mb - OLD.file_size_mb + NEW.file_size_mb,
        revision = revision + 1
    WHERE id = 'file_index';

    UPDATE index_directory_stats
    SET file_count = file_count - 1,
        total_size_mb = total_size_mb - OLD.file_size_mb
    WHERE dir = OLD.dir;
    INSERT INTO index_directory_stats (dir, file_count, total_size_mb)
    VALUES (NEW.dir, 1, NEW.file_size_mb)
    ON CONFLICT(dir) DO UPDATE SET
        file_count = file_count + 1,
        total_size_mb = total_size_mb + excluded.total_size_mb;

    UPDATE index_directory_access_stats
    SET file_count = file_count - 1
    WHERE dir = OLD.dir
      AND access_key = CASE
            WHEN OLD.list_type = 'Block' OR
                 (OLD.label = 'adult' AND OLD.list_type <> 'White')
            THEN 'blocked'
            ELSE 'normal'
          END;
    INSERT INTO index_directory_access_stats (dir, access_key, file_count)
    VALUES (
        NEW.dir,
        CASE
            WHEN NEW.list_type = 'Block' OR
                 (NEW.label = 'adult' AND NEW.list_type <> 'White')
            THEN 'blocked'
            ELSE 'normal'
        END,
        1
    )
    ON CONFLICT(dir, access_key) DO UPDATE SET
        file_count = file_count + 1;

    UPDATE index_extension_stats
    SET file_count = file_count - 1,
        total_size_mb = total_size_mb - OLD.file_size_mb
    WHERE extension = OLD.extension;
    INSERT INTO index_extension_stats (extension, file_count, total_size_mb)
    VALUES (NEW.extension, 1, NEW.file_size_mb)
    ON CONFLICT(extension) DO UPDATE SET
        file_count = file_count + 1,
        total_size_mb = total_size_mb + excluded.total_size_mb;

    UPDATE index_channel_stats
    SET file_count = file_count - 1,
        total_size_mb = total_size_mb - OLD.file_size_mb
    WHERE channel = OLD.channel AND channel_name = OLD.channel_name;
    INSERT INTO index_channel_stats
        (channel, channel_name, file_count, total_size_mb)
    VALUES (NEW.channel, NEW.channel_name, 1, NEW.file_size_mb)
    ON CONFLICT(channel, channel_name) DO UPDATE SET
        file_count = file_count + 1,
        total_size_mb = total_size_mb + excluded.total_size_mb;

    UPDATE index_list_type_stats
    SET file_count = file_count - 1
    WHERE list_type = OLD.list_type AND label = OLD.label;
    INSERT INTO index_list_type_stats (list_type, label, file_count)
    VALUES (NEW.list_type, NEW.label, 1)
    ON CONFLICT(list_type, label) DO UPDATE SET
        file_count = file_count + 1;

    UPDATE index_state
    SET total_count = (SELECT total_count FROM index_totals WHERE id = 'file_index'),
        last_updated = MAX(last_updated,
            CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
    WHERE id = 'file_index';
END;

-- Rebuild exact aggregate snapshots while the old schema_version remains in
-- index_state. New readers reject v1 until the final statement completes.
DELETE FROM index_totals;
DELETE FROM index_directory_stats;
DELETE FROM index_directory_access_stats;
DELETE FROM index_extension_stats;
DELETE FROM index_channel_stats;
DELETE FROM index_list_type_stats;

INSERT INTO index_totals (id, total_count, total_size_mb, revision)
SELECT
    'file_index',
    COUNT(*),
    COALESCE(SUM(file_size_mb), 0),
    COALESCE((
        SELECT previous_revision + 1
        FROM index_rebuild_guard
        WHERE id = 'file_index'
    ), 1)
FROM file_index;

INSERT INTO index_directory_stats (dir, file_count, total_size_mb)
SELECT dir, COUNT(*), COALESCE(SUM(file_size_mb), 0)
FROM file_index
GROUP BY dir;

INSERT INTO index_directory_access_stats (dir, access_key, file_count)
SELECT
    dir,
    CASE
        WHEN list_type = 'Block' OR (label = 'adult' AND list_type <> 'White')
        THEN 'blocked'
        ELSE 'normal'
    END AS access_key,
    COUNT(*)
FROM file_index
GROUP BY
    dir,
    CASE
        WHEN list_type = 'Block' OR (label = 'adult' AND list_type <> 'White')
        THEN 'blocked'
        ELSE 'normal'
    END;

INSERT INTO index_extension_stats (extension, file_count, total_size_mb)
SELECT extension, COUNT(*), COALESCE(SUM(file_size_mb), 0)
FROM file_index
GROUP BY extension;

INSERT INTO index_channel_stats
    (channel, channel_name, file_count, total_size_mb)
SELECT channel, channel_name, COUNT(*), COALESCE(SUM(file_size_mb), 0)
FROM file_index
GROUP BY channel, channel_name;

INSERT INTO index_list_type_stats (list_type, label, file_count)
SELECT list_type, label, COUNT(*)
FROM file_index
GROUP BY list_type, label;

UPDATE index_state
SET schema_version = 2,
    ready = COALESCE((
        SELECT previous_ready
        FROM index_schema_guard
        WHERE id = 'file_index'
    ), 0)
WHERE id = 'file_index';

DROP TABLE IF EXISTS index_schema_guard;
DROP TABLE IF EXISTS index_rebuild_guard;
