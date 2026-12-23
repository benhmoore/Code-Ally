/**
 * Cross-store schema versioning tests.
 *
 * Two guarantees are exercised for every persisted store:
 *  1. A pre-versioning (unversioned) file on disk loads as v0 and migrates
 *     forward with no data loss. Every existing install has such files.
 *  2. A file written by a NEWER build is refused with SchemaTooNewError and is
 *     left byte-identical on disk - never emptied, quarantined or overwritten.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { SessionManager } from '../SessionManager.js';
import { ConfigManager } from '../ConfigManager.js';
import { SchemaTooNewError, SCHEMA_VERSION_KEY } from '../../utils/versionedStore.js';
import { CONFIG_SCHEMA, SESSION_SCHEMA } from '../../config/schemas.js';

vi.mock('@config/paths.js', async () => {
  const actual = await vi.importActual('@config/paths.js');
  return {
    ...actual,
    getBaseConfigFile: () => '/nonexistent/base/config.json',
  };
});

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'ally-schema-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** Read a file's exact bytes so a later comparison proves it was untouched. */
async function snapshot(file: string): Promise<string> {
  return fs.readFile(file, 'utf-8');
}

describe('SessionManager schema versioning', () => {
  const legacySession = {
    id: 'legacy',
    name: 'legacy',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    working_dir: '/tmp/project',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ],
    metadata: { model: 'legacy-model' },
  };

  it('loads an unversioned legacy session as v0 without data loss', async () => {
    const manager = new SessionManager({ sessionsDir: dir });
    await manager.initialize();
    await fs.writeFile(join(dir, 'legacy.json'), JSON.stringify(legacySession, null, 2));

    const session = await manager.loadSession('legacy');

    expect(session).not.toBeNull();
    expect(session!.messages).toHaveLength(2);
    expect(session!.messages[0]!.content).toBe('hello');
    expect(session!.metadata).toEqual({ model: 'legacy-model' });
    expect(session!.working_dir).toBe('/tmp/project');
    expect(session!.schema_version).toBe(SESSION_SCHEMA.current);
    // Reading must not rewrite or quarantine the file.
    expect(JSON.parse(await snapshot(join(dir, 'legacy.json')))).toEqual(legacySession);
  });

  it('refuses a session from a newer build and leaves the file byte-identical', async () => {
    const manager = new SessionManager({ sessionsDir: dir });
    await manager.initialize();
    const file = join(dir, 'future.json');
    const raw = JSON.stringify({ ...legacySession, id: 'future', name: 'future', [SCHEMA_VERSION_KEY]: 99 }, null, 2);
    await fs.writeFile(file, raw);

    await expect(manager.loadSession('future')).rejects.toBeInstanceOf(SchemaTooNewError);

    expect(await snapshot(file)).toBe(raw);
    // Not quarantined either: the file is still exactly where it was.
    expect(await fs.readdir(join(dir, '.quarantine'))).toEqual([]);
  });

  it('round-trips a saved session with the version stamped', async () => {
    const manager = new SessionManager({ sessionsDir: dir });
    await manager.initialize();
    const name = await manager.createSession('roundtrip');
    await manager.saveSession(name, [{ role: 'user', content: 'ping' }] as never);

    const onDisk = JSON.parse(await snapshot(join(dir, 'roundtrip.json')));
    expect(onDisk[SCHEMA_VERSION_KEY]).toBe(SESSION_SCHEMA.current);

    const reloaded = new SessionManager({ sessionsDir: dir });
    const session = await reloaded.loadSession('roundtrip');
    expect(session!.messages).toHaveLength(1);
    expect(session!.messages[0]!.content).toBe('ping');
    expect(session!.schema_version).toBe(SESSION_SCHEMA.current);
  });

  it('says that a session is too new when listing rather than failing the whole listing', async () => {
    const manager = new SessionManager({ sessionsDir: dir });
    await manager.initialize();
    await manager.createSession('ok');
    const futureRaw = JSON.stringify({ ...legacySession, [SCHEMA_VERSION_KEY]: 99 }, null, 2);
    await fs.writeFile(join(dir, 'future.json'), futureRaw);

    const infos = await manager.getSessionsInfo();

    expect(infos).toMatchObject([
      { session_id: 'ok' },
      { session_id: 'future', unreadable: expect.stringContaining('newer version') },
    ]);
    expect(await snapshot(join(dir, 'future.json'))).toBe(futureRaw);
  });
});

describe('ConfigManager schema versioning', () => {
  it('loads an unversioned legacy config as v0 without data loss', async () => {
    const configPath = join(dir, 'config.json');
    await fs.writeFile(configPath, JSON.stringify({ temperature: 0.42, model: 'legacy-model' }, null, 2));

    const manager = new ConfigManager(configPath);
    await manager.initialize();

    expect(manager.getValue('temperature')).toBe(0.42);
    expect(manager.getValue('model')).toBe('legacy-model');
  });

  it('refuses a too-new config and leaves the file byte-identical', async () => {
    const configPath = join(dir, 'config.json');
    const raw = JSON.stringify({ temperature: 0.42, [SCHEMA_VERSION_KEY]: 77 }, null, 2);
    await fs.writeFile(configPath, raw);

    const manager = new ConfigManager(configPath);
    await expect(manager.initialize()).rejects.toBeInstanceOf(SchemaTooNewError);

    expect(await snapshot(configPath)).toBe(raw);
  });

  it('preserves an unknown key across a load/save cycle', async () => {
    const configPath = join(dir, 'config.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({ temperature: 0.42, a_key_from_the_future: { nested: true } }, null, 2)
    );

    const manager = new ConfigManager(configPath);
    await manager.initialize();
    await manager.setValue('temperature', 0.9);

    const persisted = JSON.parse(await snapshot(configPath));
    expect(persisted.temperature).toBe(0.9);
    expect(persisted.a_key_from_the_future).toEqual({ nested: true });
    expect(persisted[SCHEMA_VERSION_KEY]).toBe(CONFIG_SCHEMA.current);

    // And it is still there after another full load/save cycle.
    const reloaded = new ConfigManager(configPath);
    await reloaded.initialize();
    await reloaded.setValue('temperature', 0.3);
    expect(JSON.parse(await snapshot(configPath)).a_key_from_the_future).toEqual({ nested: true });
  });
});
