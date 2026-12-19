/**
 * MCPServerManager - Core lifecycle manager for MCP servers
 *
 * Singleton service implementing IService for automatic cleanup.
 * Manages MCP server connections, tool discovery, and tool execution
 * using the official MCP SDK.
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Transport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { promises as fs } from 'fs';
import { basename, join, resolve } from 'path';
import { pathToFileURL } from 'url';
import { logger } from '@services/Logger.js';
import { getMCPConfigFile } from '@config/paths.js';
import { atomicWriteFile } from '../utils/atomicFile.js';
import { ToolCapability } from '@tools/ToolCapability.js';
import type { IService } from '@shared/index.js';
import type { ActivityStream } from '@services/ActivityStream.js';
import type { MCPConfig, MCPServerConfig } from './MCPConfig.js';
import { applyConfigDefaults } from './MCPConfig.js';
import { validateConfig } from './MCPServerSpec.js';
import { MCPError } from './MCPError.js';
import { MCPServerStatus } from './types.js';
import type { MCPToolDefinition, MCPToolResult, MCPServerStatusInfo } from './types.js';
import { MCPToolFactory } from './MCPToolFactory.js';
import type { BaseTool } from '@tools/BaseTool.js';

const CONNECTION_TIMEOUT_MS = 30_000;
const DISCOVERY_TIMEOUT_MS = 30_000;
const TOOL_CALL_TIMEOUT_MS = 120_000;
const MCP_PROTOCOL_VERSION = '2026-07-28';

export class MCPServerManager implements IService {
  private clients: Map<string, Client> = new Map();
  private transports: Map<string, Transport> = new Map();
  private readonly statusListeners = new Set<() => void>();

  subscribeStatus(listener: () => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private setStatus(name: string, info: MCPServerStatusInfo): void {
    this.statuses.set(name, info);
    for (const listener of this.statusListeners) listener();
  }

  private statuses: Map<string, MCPServerStatusInfo> = new Map();
  private discoveredTools: Map<string, MCPToolDefinition[]> = new Map();
  private serverConfigs: Map<string, MCPServerConfig> = new Map();
  private activityStream: ActivityStream;
  private connecting: Map<string, Promise<BaseTool[]>> = new Map();
  private shuttingDown = false;
  private projectRoot?: string;
  private projectServers = new Set<string>();

  /** Tracks which servers belong to which marketplace plugin (serverKey -> pluginName) */
  private pluginServerOwnership: Map<string, string> = new Map();

  constructor(activityStream: ActivityStream) {
    this.activityStream = activityStream;
  }

  async initialize(): Promise<void> {
    // No-op — loadConfig() and startAutoStartServers() are called explicitly from cli.ts
  }

  async cleanup(): Promise<void> {
    await this.stopAllServers();
  }

  /**
   * Load MCP configuration from profile-level and optional project-level files.
   * Project config overrides profile config for same-named servers.
   */
  async loadConfig(projectDir?: string): Promise<void> {
    this.projectRoot = projectDir ? resolve(projectDir) : undefined;
    const profileConfig = await this.readConfigFile(getMCPConfigFile());
    let projectConfig: MCPConfig | null = null;

    if (projectDir) {
      const projectConfigPath = join(projectDir, '.ally', 'mcp-config.json');
      projectConfig = await this.readConfigFile(projectConfigPath);
    }

    // Merge: project overrides profile for same-named servers
    const merged: Record<string, MCPServerConfig> = {
      ...(profileConfig?.servers ?? {}),
      ...(projectConfig?.servers ?? {}),
    };

    this.projectServers = new Set(Object.keys(projectConfig?.servers ?? {}));
    this.serverConfigs.clear();
    for (const [name, config] of Object.entries(merged)) {
      this.serverConfigs.set(name, config);
    }

    const count = this.serverConfigs.size;
    if (count > 0) {
      logger.debug(`[MCP] Loaded ${count} server config(s)`);
    }
  }

  /**
   * Start all servers that have autoStart: true and are enabled.
   * Returns all discovered MCP tools as BaseTool instances.
   */
  async startAutoStartServers(): Promise<BaseTool[]> {
    const allTools: BaseTool[] = [];

    for (const [name, rawConfig] of this.serverConfigs.entries()) {
      const config = applyConfigDefaults(rawConfig);
      if (!config.enabled || !config.autoStart) continue;

      try {
        const tools = await this.startServer(name);
        allTools.push(...tools);
      } catch (error) {
        logger.error(`[MCP] Failed to auto-start server '${name}':`, error);
        // Continue with other servers — don't let one failure block startup
      }
    }

    return allTools;
  }

  /**
   * Start a server by name: create transport, connect, discover tools.
   * Returns BaseTool instances for all discovered tools.
   */
  async startServer(name: string): Promise<BaseTool[]> {
    const pending = this.connecting.get(name);
    if (pending) return pending;
    const attempt = this.startServerInternal(name).finally(() => {
      if (this.connecting.get(name) === attempt) this.connecting.delete(name);
    });
    this.connecting.set(name, attempt);
    return attempt;
  }

  private async startServerInternal(name: string): Promise<BaseTool[]> {
    if (this.shuttingDown) throw new MCPError('CONNECTION_FAILED', 'MCP manager is shutting down', name);
    const rawConfig = this.serverConfigs.get(name);
    if (!rawConfig) {
      throw new MCPError('SERVER_NOT_FOUND', `No configuration found for server '${name}'`, name);
    }

    const config = applyConfigDefaults(rawConfig);
    if (this.clients.has(name)) {
      throw new MCPError('ALREADY_CONNECTED', `Server '${name}' is already connected`, name);
    }

    this.setStatus(name, { status: MCPServerStatus.CONNECTING });

    try {
      const transport = this.createTransport(name, config);
      this.transports.set(name, transport);

      const client = new Client(
        { name: 'code-ally', version: '0.3.0' },
        {
          versionNegotiation: {
            mode: { pin: MCP_PROTOCOL_VERSION },
            probe: { timeoutMs: CONNECTION_TIMEOUT_MS },
          },
          capabilities: this.projectRoot
            ? { roots: { listChanged: false } }
            : {},
        }
      );
      if (this.projectRoot) {
        const projectRoot = this.projectRoot;
        client.setRequestHandler('roots/list', async () => ({
          roots: [{
            uri: pathToFileURL(projectRoot).href,
            name: basename(projectRoot),
          }],
        }));
      }
      client.onclose = () => this.invalidateConnection(name, client, 'transport closed');
      client.onerror = (error) => {
        logger.warn(`[MCP] Transport error for '${name}':`, error);
        this.invalidateConnection(name, client, error.message);
      };

      // Connect with timeout
      let connectionTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          client.connect(transport),
          new Promise<never>((_, reject) => {
            connectionTimer = setTimeout(() => reject(new MCPError('TIMEOUT', `Connection to '${name}' timed out after ${CONNECTION_TIMEOUT_MS}ms`, name)), CONNECTION_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (connectionTimer) clearTimeout(connectionTimer);
      }

      if (this.shuttingDown) {
        await transport.close().catch(() => {});
        throw new MCPError('CONNECTION_FAILED', 'MCP manager shut down during connection', name);
      }
      this.clients.set(name, client);

      // Discover tools
      const toolsResult = await client.listTools(
        undefined,
        { signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) }
      );

      const definitions: MCPToolDefinition[] = (toolsResult.tools ?? []).map(t => ({
        name: t.name,
        description: t.description ?? '',
        inputSchema: t.inputSchema,
        ...(t.annotations?.readOnlyHint === true && { readOnlyHint: true }),
      }));

      this.discoveredTools.set(name, definitions);
      this.setStatus(name, {
        status: MCPServerStatus.CONNECTED,
        toolCount: definitions.length,
      });

      logger.debug(`[MCP] Server '${name}' connected with ${definitions.length} tool(s)`);

      // Create BaseTool wrappers
      const ownerPlugin = this.pluginServerOwnership.get(name);
      // `requiresConfirmation` stays a user preference in MCP config; this is the
      // single point where it becomes a tool capability. Every MCP call reaches a
      // system outside this machine, so Network is always present; RemoteEffect is
      // what makes it confirmable.
      const capabilities = config.requiresConfirmation
        ? [ToolCapability.Network, ToolCapability.RemoteEffect]
        : [ToolCapability.Network];

      return MCPToolFactory.createTools(
        name,
        definitions,
        capabilities,
        this,
        this.activityStream,
        ownerPlugin
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus(name, { status: MCPServerStatus.ERROR, error: message });

      // Clean up partial connection
      await this.cleanupServer(name);

      if (error instanceof MCPError) throw error;
      throw new MCPError('CONNECTION_FAILED', `Failed to connect to '${name}': ${message}`, name);
    }
  }

  /**
   * Stop a server and clean up resources
   */
  async stopServer(name: string): Promise<void> {
    if (!this.serverConfigs.has(name)) {
      throw new MCPError('SERVER_NOT_FOUND', `No configuration found for server '${name}'`, name);
    }

    await this.cleanupServer(name);
    this.setStatus(name, { status: MCPServerStatus.DISCONNECTED });
    logger.debug(`[MCP] Server '${name}' stopped`);
  }

  /**
   * Ensure a server is connected (lazy start on first tool call)
   */
  async ensureConnected(name: string): Promise<void> {
    if (this.clients.has(name)) return;
    await this.startServer(name);
  }

  /**
   * Call a tool on a connected server
   */
  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<MCPToolResult> {
    const client = this.clients.get(serverName);
    if (!client) {
      throw new MCPError('SERVER_NOT_FOUND', `Server '${serverName}' is not connected`, serverName);
    }

    try {
      const deadline = AbortSignal.timeout(TOOL_CALL_TIMEOUT_MS);
      const result = await client.callTool(
        { name: toolName, arguments: args },
        {
          signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
          timeout: TOOL_CALL_TIMEOUT_MS,
        }
      );

      return {
        content: result.content,
        structuredContent: result.structuredContent,
        isError: result.isError ?? false,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.setStatus(serverName, { status: MCPServerStatus.ERROR, error: message });
      await this.cleanupServer(serverName);
      throw new MCPError('TOOL_CALL_FAILED', `Tool '${toolName}' on '${serverName}' failed: ${message}`, serverName);
    }
  }

  /**
   * Get the names of all discovered tools for a server
   */
  getDiscoveredTools(serverName: string): MCPToolDefinition[] {
    return this.discoveredTools.get(serverName) ?? [];
  }

  /**
   * Get status info for a specific server
   */
  getServerStatus(name: string): MCPServerStatusInfo {
    return this.statuses.get(name) ?? { status: MCPServerStatus.DISCONNECTED };
  }

  /**
   * Get all configured server names
   */
  getConfiguredServers(): string[] {
    return Array.from(this.serverConfigs.keys());
  }

  getConnectedServers(): string[] {
    return Array.from(this.clients.keys());
  }

  /**
   * Get the config for a specific server
   */
  getServerConfig(name: string): MCPServerConfig | undefined {
    return this.serverConfigs.get(name);
  }

  /**
   * Add or update a server configuration and save to profile config.
   *
   * Validation is enforced here so that no authoring path — the `/mcp` command,
   * the setup wizard, JSON import, or any future caller — can persist a config
   * that cannot connect (e.g. a launcher command with no arguments).
   */
  async addServerConfig(name: string, config: MCPServerConfig): Promise<void> {
    await this.saveServers({ [name]: config });
  }

  getServerSource(name: string): 'plugin' | 'project' | 'profile' {
    if (this.pluginServerOwnership.has(name)) return 'plugin';
    return this.projectServers.has(name) ? 'project' : 'profile';
  }

  private assertProfileServer(name: string): void {
    const source = this.getServerSource(name);
    if (source !== 'profile') throw new Error(`'${name}' is managed by its ${source}.`);
  }

  /** Validate an entire import before publishing a single profile change. */
  async saveServers(servers: Record<string, MCPServerConfig>, options: { createOnly?: boolean } = {}): Promise<void> {
    for (const [name, config] of Object.entries(servers)) {
      this.assertProfileServer(name);
      const { errors } = validateConfig(config);
      if (errors.length > 0) {
        throw new MCPError('TRANSPORT_ERROR', `Invalid configuration for '${name}': ${errors.join('; ')}`, name);
      }
    }
    const profile = await this.readProfileForEdit();
    if (options.createOnly) {
      for (const name of Object.keys(servers)) {
        if (Object.hasOwn(profile.servers, name)) throw new Error(`Server “${name}” already exists.`);
      }
    }
    profile.servers = { ...profile.servers, ...servers };
    await atomicWriteFile(getMCPConfigFile(), JSON.stringify(profile, null, 2));
    for (const [name, config] of Object.entries(servers)) this.serverConfigs.set(name, config);
  }

  async removeServerConfig(name: string): Promise<void> {
    this.assertProfileServer(name);
    const profile = await this.readProfileForEdit();
    if (!Object.hasOwn(profile.servers, name)) throw new Error(`No profile server named '${name}'`);
    delete profile.servers[name];
    await atomicWriteFile(getMCPConfigFile(), JSON.stringify(profile, null, 2));
    if (this.clients.has(name)) await this.stopServer(name);
    this.serverConfigs.delete(name);
    this.statuses.delete(name);
    this.discoveredTools.delete(name);
  }

  // ===========================
  // Plugin Server Management
  // ===========================

  /**
   * Add MCP server configs from a marketplace plugin.
   * Plugin servers always auto-start and are tracked by plugin ownership.
   */
  addPluginServers(pluginName: string, configs: Record<string, MCPServerConfig>): void {
    for (const [serverKey, config] of Object.entries(configs)) {
      // Plugin servers are always enabled and auto-start
      const pluginConfig: MCPServerConfig = {
        ...config,
        enabled: true,
        autoStart: true,
      };
      this.serverConfigs.set(serverKey, pluginConfig);
      this.pluginServerOwnership.set(serverKey, pluginName);
      logger.debug(`[MCP] Added plugin server '${serverKey}' from plugin '${pluginName}'`);
    }
  }

  /**
   * Stop and remove all MCP servers belonging to a plugin.
   * Returns the server keys and their discovered tool definitions (captured before deletion).
   */
  async removePluginServers(pluginName: string): Promise<Array<{serverKey: string, tools: MCPToolDefinition[]}>> {
    const removed: Array<{serverKey: string, tools: MCPToolDefinition[]}> = [];
    for (const [serverKey, owner] of this.pluginServerOwnership.entries()) {
      if (owner === pluginName) {
        // Capture tools before they are deleted
        const tools = this.discoveredTools.get(serverKey) ?? [];
        if (this.clients.has(serverKey)) {
          await this.stopServer(serverKey).catch(err =>
            logger.warn(`[MCP] Error stopping plugin server '${serverKey}': ${err}`)
          );
        }
        this.serverConfigs.delete(serverKey);
        this.statuses.delete(serverKey);
        this.discoveredTools.delete(serverKey);
        removed.push({ serverKey, tools });
      }
    }
    for (const entry of removed) {
      this.pluginServerOwnership.delete(entry.serverKey);
    }
    return removed;
  }

  /**
   * Get the plugin name that owns a server, or undefined for standalone servers.
   */
  getServerPluginOwner(serverName: string): string | undefined {
    return this.pluginServerOwnership.get(serverName);
  }

  /**
   * Check if a server is owned by a plugin.
   */
  isPluginServer(serverName: string): boolean {
    return this.pluginServerOwnership.has(serverName);
  }

  // ===========================
  // Private helpers
  // ===========================

  private createTransport(name: string, config: MCPServerConfig): Transport {
    if (config.transport === 'stdio') {
      if (!config.command) {
        throw new MCPError('TRANSPORT_ERROR', `Server '${name}' has transport 'stdio' but no command specified`, name);
      }
      const transport = new StdioClientTransport({
        command: config.command,
        args: config.args,
        env: this.createHeadlessEnvironment(config.env),
        stderr: 'pipe',
      });

      // Forward piped stderr to logger instead of inheriting to terminal
      const stderrStream = transport.stderr;
      if (stderrStream) {
        stderrStream.on('data', (chunk: Buffer) => {
          const line = chunk.toString().trimEnd();
          if (line) logger.debug(`[MCP:${name}] ${line}`);
        });
      }

      return transport;
    }

    if (config.transport === 'http') {
      if (!config.url) {
        throw new MCPError('TRANSPORT_ERROR', `Server '${name}' has transport 'http' but no url specified`, name);
      }
      return new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: config.headers ? { headers: config.headers } : undefined,
      });
    }

    throw new MCPError('TRANSPORT_ERROR', `Server '${name}' uses unsupported transport '${config.transport}'. Use stdio or Streamable HTTP (http).`, name);
  }

  /** Maximum time to wait for a single MCP server to close during shutdown. */
  private static readonly SERVER_CLOSE_TIMEOUT_MS = 5000;

  private async cleanupServer(name: string): Promise<void> {
    // A deliberate close must not publish a transient transport error via onclose.
    this.clients.delete(name);
    const transport = this.transports.get(name);
    if (transport) {
      try {
        // Timeout-bound the close to prevent a hung server from blocking shutdown
        await Promise.race([
          transport.close(),
          new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error(`Timeout closing MCP server '${name}'`)), MCPServerManager.SERVER_CLOSE_TIMEOUT_MS)
          ),
        ]);
      } catch (error) {
        logger.warn(`[MCP] Error closing transport for '${name}':`, error);
      }
      this.transports.delete(name);
    }

    this.discoveredTools.delete(name);
  }

  private async stopAllServers(): Promise<void> {
    this.shuttingDown = true;
    const pending = Array.from(this.connecting.values());
    const names = Array.from(new Set([...this.clients.keys(), ...this.transports.keys()]));
    await Promise.allSettled(
      names.map(name => this.cleanupServer(name))
    );
    await Promise.allSettled(pending);
  }

  private invalidateConnection(name: string, client: Client, reason: string): void {
    if (this.clients.get(name) !== client) return;
    this.clients.delete(name);
    this.discoveredTools.delete(name);
    this.setStatus(name, { status: MCPServerStatus.ERROR, error: reason });
  }

  private createHeadlessEnvironment(configEnv?: Record<string, string>): Record<string, string> {
    const inherited = ['PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TMP', 'TEMP', 'NODE_ENV', 'TZ'];
    const env: Record<string, string> = {};
    for (const key of inherited) {
      const value = process.env[key];
      if (value !== undefined) env[key] = value;
    }
    return {
      ...env,
      CI: '1',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'Never',
      SSH_ASKPASS_REQUIRE: 'never',
      PAGER: 'cat',
      GIT_PAGER: 'cat',
      EDITOR: 'false',
      VISUAL: 'false',
      ...configEnv,
    };
  }

  private async readConfigFile(path: string): Promise<MCPConfig | null> {
    try {
      const content = await fs.readFile(path, 'utf-8');
      return JSON.parse(content) as MCPConfig;
    } catch {
      return null;
    }
  }

  // Never serialize the merged project/plugin view or overwrite an unreadable profile.
  private async readProfileForEdit(): Promise<MCPConfig> {
    try {
      const profile = JSON.parse(await fs.readFile(getMCPConfigFile(), 'utf-8'));
      if (!profile?.servers || typeof profile.servers !== 'object' || Array.isArray(profile.servers)) {
        throw new Error('Invalid MCP profile. Expected a servers object.');
      }
      return profile;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { servers: {} };
      throw error;
    }
  }
}
