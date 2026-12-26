import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
import pino from 'pino';
import { whatsappSessions, whatsappSessionKeys, runMigrations } from '@chepibe-personal/shared';
import { WhatsAppSession } from './whatsapp-session.js';

const SESSION_ID = 'session_test';
const ALLOWED_PHONE = '61497369759';

const { makeWASocketMock } = vi.hoisted(() => ({ makeWASocketMock: vi.fn() }));

vi.mock('@whiskeysockets/baileys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@whiskeysockets/baileys')>();
  return {
    ...actual,
    default: (...args: unknown[]) => makeWASocketMock(...args),
    fetchLatestWaWebVersion: vi.fn(async () => ({ version: [2, 3000, 1000000000], isLatest: true })),
  };
});

function createFakeSocket() {
  return {
    ev: { on: vi.fn(), off: vi.fn() },
    end: vi.fn(async () => undefined),
    user: undefined,
  };
}

let sqliteClient: ReturnType<typeof createClient>;
let sqliteDb: ReturnType<typeof drizzle>;
let session: WhatsAppSession | null = null;

beforeAll(async () => {
  sqliteClient = createClient({ url: ':memory:' });
  sqliteDb = drizzle(sqliteClient, { schema: { whatsappSessions, whatsappSessionKeys } });
  await runMigrations(sqliteDb as any, './drizzle');
});

beforeEach(() => {
  vi.clearAllMocks();
  makeWASocketMock.mockImplementation(() => createFakeSocket());
});

afterEach(async () => {
  if (session) {
    await session.destroy();
    session = null;
  }
});

describe('WhatsAppSession socket configuration', () => {
  it('silences the Baileys logger with the pino child level option', async () => {
    const logger = pino({ level: 'info' }, { write: () => true } as any);
    session = new WhatsAppSession(
      SESSION_ID,
      sqliteDb as any,
      sqliteClient as any,
      {} as any,
      logger,
      ALLOWED_PHONE,
      vi.fn(),
    );

    const result = await session.reconnect();
    expect(result.ok).toBe(true);
    expect(makeWASocketMock).toHaveBeenCalledTimes(1);

    const config = makeWASocketMock.mock.calls[0][0] as Record<string, any>;
    expect(config.logger.level).toBe('silent');
  });

  it('reuses the same msgRetryCounterCache across socket reconnects', async () => {
    const logger = pino({ level: 'info' }, { write: () => true } as any);
    session = new WhatsAppSession(
      SESSION_ID,
      sqliteDb as any,
      sqliteClient as any,
      {} as any,
      logger,
      ALLOWED_PHONE,
      vi.fn(),
    );

    expect((await session.reconnect()).ok).toBe(true);
    expect((await session.reconnect()).ok).toBe(true);
    expect(makeWASocketMock).toHaveBeenCalledTimes(2);

    const firstConfig = makeWASocketMock.mock.calls[0][0] as Record<string, any>;
    const secondConfig = makeWASocketMock.mock.calls[1][0] as Record<string, any>;
    expect(firstConfig.msgRetryCounterCache).toBeDefined();
    expect(secondConfig.msgRetryCounterCache).toBe(firstConfig.msgRetryCounterCache);
  });
});
