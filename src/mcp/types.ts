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
  error?: string;
}
