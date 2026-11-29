/**
 * Read the storage coverage served by the dedicated D1 index.
 *
 * Version-2 databases may predate the optional hybrid tables. In that case
 * the regular join fails with a precise "no such table" error, so callers
 * must fall back to the original complete-snapshot semantics. Any other D1
 * error is an operational failure and must not silently change the mode.
 */

export const INDEX_COVERAGE_STATE_ID = 'file_index';

/** @typedef {{mode: 'hybrid'|'full', ready: boolean, schemaVersion: number, activatedAt: number, legacySchema?: true}} IndexCoverage */

/** @returns {IndexCoverage} */
function normalizeCoverage(row, legacySchema = false) {
    const schemaVersion = Number(row?.schema_version) || 0;
    const ready = Boolean(
        row &&
        Number(row.ready) === 1 &&
        schemaVersion === 2
    );
    const hybridEnabled = Boolean(row && Number(row.hybrid_enabled) === 1);
    const activatedAt = Number(row?.activated_at) || 0;
    return {
        mode: hybridEnabled ? 'hybrid' : 'full',
        ready,
        schemaVersion,
        activatedAt,
        ...(legacySchema ? { legacySchema: true } : {}),
    };
}

function missingOptionalModeTable(error) {
    return /no such table:\s*index_hybrid_state\b/i.test(
        String(error?.message || error || '')
    );
}

function missingIndexStateTable(error) {
    return /no such table:\s*index_state\b/i.test(
        String(error?.message || error || '')
    );
}

/**
 * @param {{prepare(sql: string): {bind(id: string): {first(): Promise<Record<string, unknown> | null>}}} | null} db
 * @returns {Promise<IndexCoverage>}
 */
export async function getIndexCoverage(db) {
    if (!db || typeof db.prepare !== 'function') {
        return normalizeCoverage(null, true);
    }

    try {
        const row = await db.prepare(`
            SELECT ready, schema_version,
                   hybrid.enabled AS hybrid_enabled,
                   hybrid.activated_at
            FROM index_state AS state
            LEFT JOIN index_hybrid_state AS hybrid
              ON hybrid.id = state.id
            WHERE state.id = ?
        `).bind(INDEX_COVERAGE_STATE_ID).first();
        return normalizeCoverage(row);
    } catch (error) {
        if (!missingOptionalModeTable(error)) {
            if (missingIndexStateTable(error)) {
                return normalizeCoverage(null, true);
            }
            throw error;
        }
    }

    // Keep the legacy fallback separate: the common path stays one D1 API
    // query, while an old version-2 schema performs only the original state
    // lookup and is explicitly marked as having no mode table.
    const row = await db.prepare(`
        SELECT ready, schema_version
        FROM index_state
        WHERE id = ?
    `).bind(INDEX_COVERAGE_STATE_ID).first();
    return normalizeCoverage(row, true);
}

export function isHybridCoverage(coverage) {
    return coverage?.mode === 'hybrid';
}
