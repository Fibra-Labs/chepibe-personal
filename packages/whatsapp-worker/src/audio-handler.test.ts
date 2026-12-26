import { describe, it, expect, vi } from 'vitest';
import { AudioHandler } from './audio-handler.js';

const OWNER_PHONE = '61497369759';
const OWNER_JID = `${OWNER_PHONE}@s.whatsapp.net`;

function createRecordingLogger() {
  const entries: Array<{ level: string; data: unknown; msg: string }> = [];
  const record = (level: string) => (data: unknown, msg?: string) => {
    entries.push({ level, data, msg: msg ?? '' });
  };
  return {
    entries,
    logger: {
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
      debug: record('debug'),
      fatal: record('fatal'),
    } as any,
  };
}

function createHandler() {
  const groqClient = {
    processAudioMessage: vi.fn().mockResolvedValue({ transcription: 'hola', summary: 'saludo' }),
  };
  const { entries, logger } = createRecordingLogger();
  const handler = new AudioHandler(groqClient as any, logger);
  return { handler, entries, groqClient };
}

function createSocket() {
  return { sendMessage: vi.fn().mockResolvedValue(undefined) } as any;
}

describe('AudioHandler privacy', () => {
  it('does not log the push name of the sender', async () => {
    const { handler, entries } = createHandler();
    await handler.handleAudioMessage(
      createSocket(),
      '5491159972013@s.whatsapp.net',
      Buffer.from('audio'),
      'audio/ogg',
      'MSG1',
      12,
      OWNER_PHONE,
      null,
      'Fabricio Sodano',
      false,
      null,
    );

    expect(entries.length).toBeGreaterThan(0);
    expect(JSON.stringify(entries)).not.toContain('Fabricio Sodano');
  });

  it('does not log the group name', async () => {
    const { handler, entries } = createHandler();
    await handler.handleAudioMessage(
      createSocket(),
      '120363000000000000@g.us',
      Buffer.from('audio'),
      'audio/ogg',
      'MSG2',
      12,
      OWNER_PHONE,
      null,
      'Fabricio Sodano',
      true,
      'Familia',
    );

    expect(entries.length).toBeGreaterThan(0);
    expect(JSON.stringify(entries)).not.toContain('Familia');
    expect(JSON.stringify(entries)).not.toContain('Fabricio Sodano');
  });

  it('keeps the sender name and group name in the reply sent to the owner', async () => {
    const { handler } = createHandler();
    const socket = createSocket();
    await handler.handleAudioMessage(
      socket,
      '120363000000000000@g.us',
      Buffer.from('audio'),
      'audio/ogg',
      'MSG3',
      12,
      OWNER_PHONE,
      null,
      'Fabricio Sodano',
      true,
      'Familia',
    );

    expect(socket.sendMessage).toHaveBeenCalledTimes(1);
    const [jid, content] = socket.sendMessage.mock.calls[0];
    expect(jid).toBe(OWNER_JID);
    expect(content.text).toContain('Familia');
    expect(content.text).toContain('Fabricio Sodano');
  });
});
