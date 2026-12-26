import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { drizzle } from 'drizzle-orm/libsql';
import { runMigrations } from '@chepibe-personal/shared';

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../drizzle', import.meta.url));

function tempDbUrl(label: string): { url: string; file: string } {
  const file = path.join(os.tmpdir(), `chepibe-migrations-${label}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
  return { url: `file:${file}`, file };
}

describe('runMigrations concurrency', () => {
  it('succeeds when several processes migrate the same database at the same time', async () => {
    const { url, file } = tempDbUrl('race');
    const clients = Array.from({ length: 5 }, () => createClient({ url }));

    try {
      for (const client of clients) {
        await client.execute('PRAGMA busy_timeout=5000');
      }

      const dbs = clients.map((client) => drizzle(client));
      const results = await Promise.all(
        dbs.map((db) => runMigrations(db as any, MIGRATIONS_FOLDER)),
      );

      expect(results).toEqual([true, true, true, true, true]);

      const applied = await clients[0].execute('SELECT COUNT(*) AS count FROM __drizzle_migrations');
      expect(Number(applied.rows[0].count)).toBe(4);

      const tables = await clients[0].execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('whatsapp_sessions', 'whatsapp_session_keys')",
      );
      expect(tables.rows.map((row) => row.name).sort()).toEqual(['whatsapp_session_keys', 'whatsapp_sessions']);
    } finally {
      for (const client of clients) client.close();
      fs.rmSync(file, { force: true });
    }
  });

  it('is a no-op when migrations are already applied', async () => {
    const { url, file } = tempDbUrl('noop');
    const client = createClient({ url });

    try {
      const db = drizzle(client);
      expect(await runMigrations(db as any, MIGRATIONS_FOLDER)).toBe(true);
      expect(await runMigrations(db as any, MIGRATIONS_FOLDER)).toBe(true);

      const applied = await client.execute('SELECT COUNT(*) AS count FROM __drizzle_migrations');
      expect(Number(applied.rows[0].count)).toBe(4);
    } finally {
      client.close();
      fs.rmSync(file, { force: true });
    }
  });
});
