// A small D1 stand-in on Node's built-in SQLite, so tests run the real schema and SQL.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

const MIGRATIONS = new URL('../../worker/migrations/', import.meta.url);

export function fakeD1() {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
  }
  const fix = (args) => args.map((a) => (a === undefined ? null : typeof a === 'boolean' ? Number(a) : a));
  const statement = (sql, args = []) => ({
    bind: (...a) => statement(sql, fix(a)),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => {
      // Like D1, run() on a query (SELECT or RETURNING) also gives its rows (batches use run()).
      if (/\bRETURNING\b/i.test(sql) || /^\s*SELECT\b/i.test(sql)) { const rows = db.prepare(sql).all(...args); return { meta: { changes: rows.length }, results: rows }; }
      const r = db.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  return {
    raw: db,
    prepare: (sql) => statement(sql),
    batch: async (stmts) => {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}
