import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import { sql, eq } from 'drizzle-orm';
import { whatsappSessionKeys, runMigrations } from '@chepibe-personal/shared';

const SESSION_ID = 'session_test';

const mockLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  fatal: vi.fn(),
};

let sqliteClient: ReturnType<typeof createClient>;
let sqliteDb: ReturnType<typeof drizzle>;

import { SignalKeyStore } from './signal-key-store.js';

describe('SignalKeyStore', () => {
  let store: SignalKeyStore;

  beforeAll(async () => {
    sqliteClient = createClient({ url: ':memory:' });
    sqliteDb = drizzle(sqliteClient, { schema: { whatsappSessionKeys } });

    await sqliteClient.execute(`PRAGMA journal_mode = WAL;`);
    await runMigrations(sqliteDb as any, './drizzle');
  });

  beforeEach(() => {
    vi.clearAllMocks();

    store = new SignalKeyStore(
      SESSION_ID,
      sqliteDb,
      sqliteClient,
      mockLogger as any,
    );
  });

  afterEach(async () => {
    await store.destroy().catch(() => {});
    await sqliteDb.delete(whatsappSessionKeys)
      .where(eq(whatsappSessionKeys.sessionId, SESSION_ID));
  });

  describe('destroy()', () => {
    it('clears the flush interval', () => {
      expect((store as any).flushInterval).toBeDefined();

      store.destroy();

      expect((store as any).flushInterval).toBeUndefined();
    });

    it('flushes pending mutations on destroy', async () => {
      const testKey = { public: Buffer.from('pub'), private: Buffer.from('priv') };
      await store.set({
        'pre-key': { key1: testKey },
      });

      await store.destroy();

      const rows = await sqliteDb.select()
        .from(whatsappSessionKeys)
        .where(eq(whatsappSessionKeys.sessionId, SESSION_ID));

      expect(rows.length).toBeGreaterThan(0);
      expect(rows.some(r => r.keyType === 'pre-key' && r.keyId === 'key1')).toBe(true);
    });

    it('resolves even if flush has nothing to do', async () => {
      await expect(store.destroy()).resolves.toBeUndefined();
    });

    it('is safe to call destroy multiple times', async () => {
      await store.destroy();
      await expect(store.destroy()).resolves.toBeUndefined();
    });
  });

  describe('forceFlush() before destroy()', () => {
    it('forceFlush + destroy does not double-flush', async () => {
      const testKey = { public: Buffer.from('pub'), private: Buffer.from('priv') };
      await store.set({
        'pre-key': { key1: testKey },
      });

      await store.forceFlush();

      const rowsAfterFlush = await sqliteDb.select()
        .from(whatsappSessionKeys)
        .where(eq(whatsappSessionKeys.sessionId, SESSION_ID));
      const afterFlushCount = rowsAfterFlush.length;

      await store.destroy();

      const rowsAfterDestroy = await sqliteDb.select()
        .from(whatsappSessionKeys)
        .where(eq(whatsappSessionKeys.sessionId, SESSION_ID));

      expect(rowsAfterDestroy.length).toBe(afterFlushCount);
    });
  });

  describe('set() and get() round-trip', () => {
    it('stores and retrieves keys', async () => {
      const testKey = { public: Buffer.from('pub1'), private: Buffer.from('priv1') };
      await store.set({
        'pre-key': { key1: testKey },
      });
      await store.forceFlush();

      const result = await store.get('pre-key', ['key1']);
      expect(result.key1).toBeDefined();
    });

    it('retrieves keys from DB after flush', async () => {
      const testKey = { public: Buffer.from('pub2'), private: Buffer.from('priv2') };
      await store.set({
        'pre-key': { key2: testKey },
      });
      await store.forceFlush();

      const store2 = new SignalKeyStore(
        SESSION_ID,
        sqliteDb,
        sqliteClient,
        mockLogger as any,
      );

      await store2.loadFromDB();

      const result = await store2.get('pre-key', ['key2']);
      expect(result.key2).toBeDefined();

      await store2.destroy();
    });

    it('stores and retrieves message-secret records', async () => {
      const secret = {
        secret: Buffer.from('0123456789abcdef0123456789abcdef'),
        timestampS: 1798301127,
      };
      await store.set({
        'message-secret': { '207661769433137_1.0_AC10BC75C311963FC7C53F5267B07F69': secret },
      });
      await store.forceFlush();

      const result = await store.get('message-secret', ['207661769433137_1.0_AC10BC75C311963FC7C53F5267B07F69']);
      expect(result['207661769433137_1.0_AC10BC75C311963FC7C53F5267B07F69']).toEqual(secret);
    });
  });

  describe('listIds()', () => {
    it('lists ids of a type from the in-memory cache before flush', async () => {
      const testKey = { public: Buffer.from('pubA'), private: Buffer.from('privA') };
      await store.set({ 'pre-key': { keyA: testKey, keyB: testKey } });

      const ids: string[] = [];
      for await (const id of store.listIds('pre-key')) ids.push(id);

      expect(ids.sort()).toEqual(['keyA', 'keyB']);
    });

    it('lists ids of a type from the database without duplicates after flush', async () => {
      const testKey = { public: Buffer.from('pubB'), private: Buffer.from('privB') };
      await store.set({ 'pre-key': { keyC: testKey } });
      await store.forceFlush();

      const store2 = new SignalKeyStore(SESSION_ID, sqliteDb, sqliteClient, mockLogger as any);
      const ids: string[] = [];
      for await (const id of store2.listIds('pre-key')) ids.push(id);

      expect(ids).toEqual(['keyC']);
      await store2.destroy();
    });

    it('returns only the ids of the requested type', async () => {
      await store.set({
        'pre-key': { keyD: { public: Buffer.from('pub'), private: Buffer.from('priv') } },
        'message-secret': { msg1: { secret: Buffer.from('0123456789abcdef0123456789abcdef') } },
      });
      await store.forceFlush();

      const ids: string[] = [];
      for await (const id of store.listIds('message-secret')) ids.push(id);

      expect(ids).toEqual(['msg1']);
    });

    it('does not list ids deleted before the flush', async () => {
      const testKey = { public: Buffer.from('pubE'), private: Buffer.from('privE') };
      await store.set({ 'pre-key': { keyE: testKey } });
      await store.forceFlush();

      await store.set({ 'pre-key': { keyE: null } });

      const ids: string[] = [];
      for await (const id of store.listIds('pre-key')) ids.push(id);

      expect(ids).not.toContain('keyE');
    });
  });

  describe('deletes', () => {
    it('does not return a key deleted before the flush', async () => {
      const testKey = { public: Buffer.from('pubF'), private: Buffer.from('privF') };
      await store.set({ 'pre-key': { keyF: testKey } });
      await store.forceFlush();

      await store.set({ 'pre-key': { keyF: null } });

      const beforeFlush = await store.get('pre-key', ['keyF']);
      expect(beforeFlush.keyF).toBeUndefined();

      await store.forceFlush();

      const afterFlush = await store.get('pre-key', ['keyF']);
      expect(afterFlush.keyF).toBeUndefined();
    });

    it('keeps only the last mutation of a key when set and delete happen before flush', async () => {
      const testKey = { public: Buffer.from('pubG'), private: Buffer.from('privG') };
      await store.set({ 'pre-key': { keyG: testKey } });
      await store.set({ 'pre-key': { keyG: null } });
      await store.forceFlush();

      const rows = await sqliteDb.select().from(whatsappSessionKeys)
        .where(eq(whatsappSessionKeys.keyId, 'keyG'));
      expect(rows.length).toBe(0);
    });
  });

  describe('app-state-sync-key', () => {
    it('revives stored values as AppStateSyncKeyData instances', async () => {
      const keyData = Buffer.from('app-state-key-bytes');
      await store.set({
        'app-state-sync-key': { 'key-1': { keyData } },
      });
      await store.forceFlush();

      const result = await store.get('app-state-sync-key', ['key-1']);
      expect(Buffer.from(result['key-1'].keyData)).toEqual(keyData);
    });
  });
});
