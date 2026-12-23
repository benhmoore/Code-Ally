/**
 * MCP server configuration model
 *
 * Format matches Task Ally for cross-app portability.
 * The user's own servers are in the data folder, and a project can bring more.
 * Of two with the same name, the project's is used.
 */

export interface MCPConfig {
  servers: Record<string, MCPServerConfig>;
}

export interface MCPServerConfig {
  /** Transport type: stdio (local process) or http (Streamable HTTP) */
  transport: 'stdio' | 'http';
  /** Command to execute (stdio only) */
  command?: string;
  /** Command arguments (stdio only) */
  args?: string[];
  /** Environment variables for the process (stdio only) */
  env?: Record<string, string>;
  /** Server URL (http only) */
  url?: string;
  /** HTTP headers (http only) */
  headers?: Record<string, string>;
  /** Pre-registered OAuth client, for servers without dynamic registration (http only) */
  oauth?: { clientId?: string; callbackPort?: number };
  /** Whether this server is enabled (default: true) */
  enabled?: boolean;
  /** Whether tool calls require user confirmation (default: true) */
  requiresConfirmation?: boolean;
  /** Whether to auto-start on session init (default: false) */
  autoStart?: boolean;
}

/**
 * Apply defaults to a server config
 */
export function applyConfigDefaults(config: MCPServerConfig): Required<Pick<MCPServerConfig, 'enabled' | 'requiresConfirmation' | 'autoStart'>> & MCPServerConfig {
  return {
    ...config,
    enabled: config.enabled ?? true,
    requiresConfirmation: config.requiresConfirmation ?? true,
    autoStart: config.autoStart ?? false,
  };
}
