/**
 * Popular MCP server presets for guided setup
 *
 * Shared between SetupWizardView and /mcp add command.
 */

import type { MCPServerConfig } from './MCPConfig.js';

export interface MCPPreset {
  /** Display name shown in wizard */
  displayName: string;
  /** Brief description */
  description: string;
  /** Pre-filled config (user may need to supply a path or env var) */
  config: MCPServerConfig;
  /** If true, prompt user for a directory path (e.g., filesystem root) */
  needsPath?: boolean;
  /** Placeholder hint for path input */
  pathHint?: string;
}

export const MCP_PRESETS: Record<string, MCPPreset> = {
  filesystem: {
    displayName: 'Filesystem',
    description: 'Read and write files under a directory you choose',
    config: {
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem'],
      enabled: true,
      requiresConfirmation: true,
      autoStart: false,
    },
    needsPath: true,
    pathHint: '/path/to/allowed/directory',
  },
  memory: {
    displayName: 'Memory',
    description: 'Persistent knowledge graph the assistant can read and write',
    config: {
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-memory'],
      enabled: true,
      requiresConfirmation: false,
      autoStart: false,
    },
  },
  'sequential-thinking': {
    displayName: 'Sequential Thinking',
    description: 'Structured step-by-step reasoning tool',
    config: {
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
      enabled: true,
      requiresConfirmation: false,
      autoStart: false,
    },
  },
};

/** Ordered list of preset keys for display */
export const MCP_PRESET_ORDER = [
  'filesystem',
  'memory',
  'sequential-thinking',
] as const;

/**
 * Build a finalized MCPServerConfig from a preset, optionally
 * appending a user-supplied path to the arguments.
 */
export function buildConfigFromPreset(
  preset: MCPPreset,
  path?: string
): MCPServerConfig {
  const config = { ...preset.config, args: [...(preset.config.args ?? [])] };

  if (preset.needsPath && path) {
    config.args!.push(path);
  }

  return config;
}
