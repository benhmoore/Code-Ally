/**
 * Shared types for MCP (Model Context Protocol) server integration
 */

export interface MCPToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  /** Presentation hint only. Never authorizes an operation. */
  readOnlyHint?: boolean;
}

export interface MCPToolResult {
  content: Array<{ type: string; text?: string; [key: string]: any }>;
  structuredContent?: unknown;
  isError: boolean;
}

export enum MCPServerStatus {
  DISCONNECTED = 'disconnected',
  CONNECTING = 'connecting',
  CONNECTED = 'connected',
  ERROR = 'error',
}

export interface MCPServerStatusInfo {
  status: MCPServerStatus;
  toolCount?: number;
  /** Why there is no connection, and what to do about it. */
  error?: string;
  /** What the server printed and what the failure was called, to look into it. */
  details?: string;
}
