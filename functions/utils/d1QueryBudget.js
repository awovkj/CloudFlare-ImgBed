// D1 Free allows 50 API queries per Worker invocation. Keep five calls for
// routing/configuration outside these maintenance workflows. A batch is one
// API query regardless of the number of prepared statements it contains.
export const D1_INVOCATION_QUERY_BUDGET = 45;
export const D1_QUERY_BUDGET_EXHAUSTED = 'D1_QUERY_BUDGET_EXHAUSTED';

const environmentBudgets = new WeakMap();
const bindingIdentities = new WeakMap();
const originalStatements = new WeakMap();

export function createD1QueryBudget(limit = D1_INVOCATION_QUERY_BUDGET) {
    const maxQueries = Math.max(1, Math.min(
        D1_INVOCATION_QUERY_BUDGET,
        Math.floor(Number(limit) || D1_INVOCATION_QUERY_BUDGET),
    ));
    return {
        limit: maxQueries,
        used: 0,
        get remaining() {
            return Math.max(0, this.limit - this.used);
        },
        ensure(count = 1) {
            if (this.remaining < count) {
                throw Object.assign(new Error('D1 invocation query budget exhausted; retry in a new request'), {
                    code: D1_QUERY_BUDGET_EXHAUSTED,
                });
            }
        },
        consume() {
            this.ensure();
            this.used++;
        },
        snapshot() {
            return { limit: this.limit, used: this.used, remaining: this.remaining };
        },
    };
}

export function isD1QueryBudgetError(error) {
    return error?.code === D1_QUERY_BUDGET_EXHAUSTED ||
        /D1 invocation query budget exhausted/i.test(String(error?.message || error || ''));
}

export function getD1BindingIdentity(binding) {
    return bindingIdentities.get(binding) || binding;
}

function wrapStatement(statement, budget) {
    const wrapped = new Proxy(statement, {
        get(target, property) {
            if (property === 'bind') {
                return (...values) => wrapStatement(target.bind(...values), budget);
            }
            const value = Reflect.get(target, property, target);
            if (typeof value !== 'function') return value;
            if (typeof property === 'string' && ['first', 'all', 'run', 'raw'].includes(property)) {
                return async (...args) => {
                    budget.consume();
                    return value.apply(target, args);
                };
            }
            return value.bind(target);
        },
    });
    originalStatements.set(wrapped, statement);
    return wrapped;
}

function wrapBinding(binding, budget) {
    if (!binding || typeof binding.prepare !== 'function') return binding;
    const original = getD1BindingIdentity(binding);
    const wrapped = new Proxy(original, {
        get(target, property) {
            if (property === 'prepare') {
                return sql => wrapStatement(target.prepare(sql), budget);
            }
            const value = Reflect.get(target, property, target);
            if (typeof value !== 'function') return value;
            if (property === 'batch') {
                return async statements => {
                    budget.consume();
                    // Native D1 expects native statements. Unwrapping also
                    // prevents mock batches from charging each inner query.
                    return target.batch(statements.map(statement =>
                        originalStatements.get(statement) || statement));
                };
            }
            if (property === 'exec') {
                return async (...args) => {
                    budget.consume();
                    return value.apply(target, args);
                };
            }
            return value.bind(target);
        },
    });
    bindingIdentities.set(wrapped, original);
    return wrapped;
}

/**
 * Reuse the same scope for nested workflows, while a fresh entry using the
 * original env receives a fresh budget. Both D1 bindings share the counter.
 */
export function withD1QueryBudget(env, budget = createD1QueryBudget()) {
    if (environmentBudgets.has(env)) return env;
    const scoped = { ...env };
    scoped.img_index = wrapBinding(env?.img_index, budget);
    scoped.img_d1 = wrapBinding(env?.img_d1, budget);
    environmentBudgets.set(scoped, budget);
    return scoped;
}

export function getD1QueryBudget(env) {
    return environmentBudgets.get(env) || null;
}
