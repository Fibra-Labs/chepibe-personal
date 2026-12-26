import { randomUUID } from "node:crypto";
import { createClient as createLibsqlClient, type Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { sqliteTable, text, integer, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql, eq, and, inArray } from "drizzle-orm";
import { migrate } from "drizzle-orm/libsql/migrator";

export { eq, and, inArray };

const MIGRATION_LOCK_ID = 1;
const MIGRATION_LOCK_LEASE_MS = 60_000;
const MIGRATION_LOCK_POLL_MS = 250;
const MIGRATION_LOCK_TIMEOUT_MS = 60_000;
const MIGRATION_MAX_ATTEMPTS = 5;
const MIGRATION_RETRY_BASE_MS = 250;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jitteredDelay(baseMs: number): number {
  return Math.floor(baseMs / 2 + Math.random() * (baseMs / 2));
}

export const whatsappSessions = sqliteTable("whatsapp_sessions", {
  id: text("id").primaryKey(),
  phoneNumber: text("phone_number"),
  status: text("status").default("pending").notNull(),
  creds: text("creds"),
  createdAt: integer("created_at").default(sql`(unixepoch())`).notNull(),
  updatedAt: integer("updated_at").default(sql`(unixepoch())`).notNull(),
});

export const whatsappSessionKeys = sqliteTable("whatsapp_session_keys", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: text("session_id").notNull(),
  keyType: text("key_type").notNull(),
  keyId: text("key_id").notNull(),
  keyData: text("key_data"),
  createdAt: integer("created_at").default(sql`(unixepoch())`).notNull(),
  updatedAt: integer("updated_at").default(sql`(unixepoch())`).notNull(),
}, (table) => [
  uniqueIndex("uq_session_keys_type_id").on(table.sessionId, table.keyType, table.keyId),
]);

const schema = { whatsappSessions, whatsappSessionKeys };

export type Db = ReturnType<typeof drizzle<typeof schema, Client>>;

export interface DbWithClient {
  db: Db;
  client: Client;
}

export async function createDb(config: { url: string; authToken?: string }): Promise<DbWithClient> {
  const clientConfig: { url: string; authToken?: string } = { url: config.url };
  if (config.authToken) {
    clientConfig.authToken = config.authToken;
  }
  const client = createLibsqlClient(clientConfig);

  if (config.url.startsWith("file")) {
    await client.execute("PRAGMA journal_mode=DELETE");
    await client.execute("PRAGMA busy_timeout=5000");
  }

  const db = drizzle(client, { schema });
  return { db, client };
}

async function acquireMigrationLock(db: Db, owner: string): Promise<void> {
  await db.run(sql`CREATE TABLE IF NOT EXISTS __migration_lock (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`);

  const deadline = Date.now() + MIGRATION_LOCK_TIMEOUT_MS;
  for (;;) {
    const now = Date.now();
    const result = await db.run(sql`
      INSERT INTO __migration_lock (id, owner, expires_at)
      VALUES (${MIGRATION_LOCK_ID}, ${owner}, ${now + MIGRATION_LOCK_LEASE_MS})
      ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
      WHERE __migration_lock.expires_at <= ${now}
    `);
    if (result.rowsAffected === 1) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error("Timed out waiting for the database migration lock");
    }
    await sleep(jitteredDelay(MIGRATION_LOCK_POLL_MS));
  }
}

async function releaseMigrationLock(db: Db, owner: string): Promise<void> {
  await db.run(sql`DELETE FROM __migration_lock WHERE id = ${MIGRATION_LOCK_ID} AND owner = ${owner}`);
}

export async function runMigrations(db: Db, migrationsFolder = "./drizzle"): Promise<boolean> {
  const lockOwner = randomUUID();
  try {
    await acquireMigrationLock(db, lockOwner);
  } catch (err) {
    throw new Error(`Database migrations failed from "${migrationsFolder}": ${err}`);
  }

  try {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MIGRATION_MAX_ATTEMPTS; attempt++) {
      try {
        await migrate(db as any, { migrationsFolder });
        return true;
      } catch (err) {
        lastError = err;
        if (attempt < MIGRATION_MAX_ATTEMPTS) {
          await sleep(jitteredDelay(MIGRATION_RETRY_BASE_MS * 2 ** (attempt - 1)));
        }
      }
    }
    throw lastError;
  } catch (err) {
    throw new Error(`Database migrations failed from "${migrationsFolder}": ${err}`);
  } finally {
    await releaseMigrationLock(db, lockOwner).catch(() => undefined);
  }
}
