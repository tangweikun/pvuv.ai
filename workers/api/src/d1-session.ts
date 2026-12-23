/**
 * Dashboard reads can use a D1 session so they go to a replica once the
 * database has read replication enabled. Writes and auth stay on env.DB.
 *
 * withSession() is a no-op against the primary when replication is off, so
 * this is safe to ship before that setting is flipped. Do not call it on
 * paths that UPDATE/INSERT (token last_used_at, funnel writes, site edits).
 */
export function withReadSession(db: D1Database): D1Database {
  const withSession = (db as D1Database & {
    withSession?: (constraint: string) => D1Database;
  }).withSession;
  if (typeof withSession !== 'function') return db;
  try {
    return withSession.call(db, 'first-unconstrained');
  } catch {
    return db;
  }
}
