/**
 * Management mutations are committed to KV before their search index update.
 * Awaiting the index helper guarantees that either D1 is current or the
 * operation's immutable recovery journal has been persisted before success is
 * reported. Background-only work could otherwise be canceled after the source
 * mutation and leave a permanent stale index row.
 */
export async function requireIndexMutation(resultPromise, action) {
    const result = await resultPromise;
    if (result?.success === true) return result;

    const error = new Error(`Index update failed after ${action}`);
    error.code = 'INDEX_MUTATION_FAILED';
    error.indexError = result?.error || 'Unknown index update failure';
    throw error;
}
