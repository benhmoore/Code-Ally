/**
 * Persisted store schemas.
 *
 * One declaration per file Ally writes into the user's home directory. Reads go
 * through `migrateRecord(parsed, SCHEMA)`, writes through
 * `stampVersion(value, SCHEMA)`; see `src/utils/versionedStore.ts`.
 *
 * Files written before versioning existed carry no `schema_version` key, are
 * read as v0, and are upgraded sequentially. Identity migrations are declared
 * explicitly so `migrations.length === current` remains a hard invariant.
 */

import {
  defineStoreSchema,
  type StoreRecord,
  type StoreSchema,
} from '../utils/versionedStore.js';
import { normalizePermissionConfig } from '../security/PermissionMode.js';

/** v0 and v1 are structurally identical for this store. */
const identity = (data: StoreRecord): StoreRecord => data;

/** Generated idle messages are gone, with the setting for them and their saved queue. */
const withoutIdleMessages = ({ enable_idle_messages: _setting, idle_messages: _queue, ...rest }: StoreRecord): StoreRecord => rest;

/** Settings that no longer did anything. */
const UNREAD_SETTINGS = new Set([
  'dir_tree_enable', 'dir_tree_max_depth', 'dir_tree_max_files',
  'read_max_tokens',
  'tool_call_max_retries', 'tool_call_repair_attempts', 'tool_call_retry_enabled', 'tool_call_verbose_errors',
]);

/** ~/.ally/projects/<key>/sessions/<name>.json */
export const SESSION_SCHEMA: StoreSchema = defineStoreSchema({
  kind: 'session',
  current: 5,
  migrations: [
    identity,
    (data: StoreRecord): StoreRecord => {
      const messages = Array.isArray(data.messages) ? data.messages : [];
      const persisted = messages.filter((message) => {
        if (!message || typeof message !== 'object') return false;
        return (message as { role?: unknown }).role !== 'system';
      });
      return {
        ...data,
        messages: persisted,
        transcript: Array.isArray(data.transcript) ? data.transcript : persisted,
      };
    },
    identity,
    withoutIdleMessages,
    // Up to v4 a session listed the plugins it had, and there are none any more.
    ({ active_plugins: _plugins, ...rest }: StoreRecord): StoreRecord => rest,
  ],
});

/** ~/.ally/profiles/<profile>/config.json */
export const CONFIG_SCHEMA: StoreSchema = defineStoreSchema({
  kind: 'config',
  current: 7,
  migrations: [
    identity,
    (data: StoreRecord): StoreRecord => {
      const { compact_threshold: _threshold, show_context_in_prompt: _showContext, ...rest } = data;
      return rest;
    },
    // v3 adds the optional `hooks` key. Absence is valid, so nothing to move.
    identity,
    normalizePermissionConfig,
    // Up to v4 `theme` had no effect and allowed names that no longer exist.
    (data: StoreRecord): StoreRecord => {
      const { theme, ...rest } = data;
      return theme === 'dark' || theme === 'light' ? data : rest;
    },
    withoutIdleMessages,
    (data: StoreRecord): StoreRecord => Object.fromEntries(Object.entries(data).filter(([key]) => !UNREAD_SETTINGS.has(key))),
  ],
});
