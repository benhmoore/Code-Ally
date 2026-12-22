/**
 * Encrypted per-profile storage for MCP secrets: OAuth tokens and clients, and
 * header or environment values entered in a private form.
 *
 * Entries are bound to the server's destination as well as its name. A project
 * config that reuses a profile server's name therefore cannot receive that
 * server's credentials.
 */

import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import type { StoredOAuthClientInformation, StoredOAuthTokens } from '@modelcontextprotocol/client';
import { getMCPConfigFile } from '@config/paths.js';
import { CryptoService, CRYPTO_SALTS } from '@services/CryptoService.js';
import { logger } from '@services/Logger.js';
import { atomicWriteFile } from '../utils/atomicFile.js';
import type { MCPServerConfig } from './MCPConfig.js';

/** Values the user supplies privately. They never enter the config file or the conversation. */
export interface MCPServerSecrets {
  headers?: Record<string, string>;
  env?: Record<string, string>;
  oauthClientSecret?: string;
}

export interface MCPServerCredentials extends MCPServerSecrets {
  oauth?: {
    client?: StoredOAuthClientInformation;
    /** Loopback port in the client's registered redirect URI. */
    redirectPort?: number;
    tokens?: StoredOAuthTokens;
    /** Scopes a server asked for that the stored tokens do not cover. */
    pendingScope?: string;
  };
}

interface Entry {
  name: string;
  target: string;
  credentials: MCPServerCredentials;
}

function targetOf(config: MCPServerConfig): string {
  return config.transport === 'http'
    ? new URL(config.url ?? '').href
    : JSON.stringify([config.command, ...(config.args ?? [])]);
}

export class MCPCredentialStore {
  private writes: Promise<unknown> = Promise.resolve();
  private readonly crypto: CryptoService;

  constructor(keyPath?: string) {
    this.crypto = new CryptoService({ salt: CRYPTO_SALTS.MCP, keyPath });
  }

  private get file(): string {
    return join(dirname(getMCPConfigFile()), 'mcp-credentials.json');
  }

  private async readEntries(): Promise<Entry[]> {
    let content: string;
    try {
      content = await fs.readFile(this.file, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    try {
      const { credentials } = JSON.parse(content) as { credentials: string };
      return JSON.parse(this.crypto.decrypt(this.crypto.unwrapEncrypted(credentials))) as Entry[];
    } catch {
      throw new Error(`Could not read saved MCP credentials. Delete ${this.file} and sign in again.`);
    }
  }

  private async writeEntries(entries: Entry[]): Promise<void> {
    const credentials = this.crypto.wrapEncrypted(this.crypto.encrypt(JSON.stringify(entries)));
    await fs.mkdir(dirname(this.file), { recursive: true });
    await atomicWriteFile(this.file, JSON.stringify({ credentials }, null, 2), { mode: 0o600 });
  }

  /** Serialize read-modify-write cycles so concurrent servers keep each other's entries. */
  private enqueue(operation: () => Promise<void>): Promise<void> {
    const next = this.writes.then(operation);
    this.writes = next.catch(() => undefined);
    return next;
  }

  async get(name: string, config: MCPServerConfig): Promise<MCPServerCredentials> {
    await this.writes;
    try {
      const target = targetOf(config);
      return (await this.readEntries()).find(entry => entry.name === name && entry.target === target)?.credentials ?? {};
    } catch (error) {
      // Servers that need no credentials must still connect.
      logger.warn('[MCP]', error instanceof Error ? error.message : String(error));
      return {};
    }
  }

  update(
    name: string,
    config: MCPServerConfig,
    change: (credentials: MCPServerCredentials) => MCPServerCredentials,
  ): Promise<void> {
    return this.enqueue(async () => {
      const target = targetOf(config);
      const entries = await this.readEntries();
      const index = entries.findIndex(entry => entry.name === name && entry.target === target);
      const credentials = change(index < 0 ? {} : entries[index]!.credentials);
      if (index < 0) entries.push({ name, target, credentials });
      else entries[index] = { name, target, credentials };
      await this.writeEntries(entries);
    });
  }

  delete(name: string, config: MCPServerConfig): Promise<void> {
    return this.enqueue(async () => {
      const target = targetOf(config);
      const entries = await this.readEntries();
      const kept = entries.filter(entry => entry.name !== name || entry.target !== target);
      if (kept.length !== entries.length) await this.writeEntries(kept);
    });
  }
}
