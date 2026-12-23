/**
 * MCPTool - BaseTool wrapper for a single MCP server tool
 *
 * One instance per discovered MCP tool. Provides getFunctionDefinition()
 * from the server's JSON Schema (see tools/jsonSchema.ts), and executeImpl()
 * that delegates to MCPServerManager.
 */

import { plural } from '../ui/theme/format.js';
import { presentMCPResult } from './presentation.js';
import { BaseTool } from '@tools/BaseTool.js';
import { normalizeToolSchema } from '@tools/jsonSchema.js';
import type { ToolResult, FunctionDefinition, ToolParameters } from '@shared/index.js';
import type { ActivityStream } from '@services/ActivityStream.js';
import type { MCPServerManager } from './MCPServerManager.js';
import type { MCPToolDefinition } from './types.js';
import { toKebabCase } from '@utils/namingValidation.js';
import { logger } from '@services/Logger.js';
import { ToolCapability } from '@tools/ToolCapability.js';

export class MCPTool extends BaseTool {
  readonly name: string;
  readonly description: string;
  readonly capabilities: readonly ToolCapability[];
  readonly displayName: string;
  readonly pluginName: string;

  readonly serverName: string;
  readonly readOnlyHint: boolean;
  private readonly originalToolName: string;
  private readonly parameters: ToolParameters;
  private readonly serverManager: MCPServerManager;

  constructor(
    serverName: string,
    definition: MCPToolDefinition,
    capabilities: readonly ToolCapability[],
    serverManager: MCPServerManager,
    activityStream: ActivityStream,
    /** If this tool comes from a marketplace plugin, the plugin name */
    ownerPluginName?: string
  ) {
    super(activityStream);

    this.serverName = serverName;
    this.readOnlyHint = definition.readOnlyHint === true;
    this.originalToolName = definition.name;
    this.parameters = normalizeToolSchema(definition.inputSchema);
    this.serverManager = serverManager;

    // Naming: mcp-{serverName}-{toolName} all kebab-case
    const serverPart = toKebabCase(serverName);
    const toolPart = toKebabCase(definition.name);
    this.name = `mcp-${serverPart}-${toolPart}`;

    this.description = definition.description || `MCP tool ${definition.name} from ${serverName}`;
    this.capabilities = capabilities;
    this.pluginName = ownerPluginName ? `plugin:${ownerPluginName}` : `mcp:${serverName}`;

    // Human-readable display: "ServerName / Tool Name"
    const displayServer = serverName.charAt(0).toUpperCase() + serverName.slice(1);
    const displayTool = definition.name
      .replace(/[-_]/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase());
    this.displayName = `${displayServer} / ${displayTool}`;
  }

  getFunctionDefinition(): FunctionDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: this.parameters,
      },
    };
  }

  protected async executeImpl(args: any): Promise<ToolResult> {
    this.captureParams(args);

    try {
      // Models carry over the 'description' label Ally's own tools take. It is
      // an argument here only when the server declares it.
      const callArgs = { ...args };
      if (!Object.hasOwn(this.parameters.properties, 'description')) delete callArgs.description;

      // Ensure server is connected (lazy start)
      await this.serverManager.ensureConnected(this.serverName);

      // Call the tool
      const result = this.currentAbortSignal
        ? await this.serverManager.callTool(
            this.serverName,
            this.originalToolName,
            callArgs,
            this.currentAbortSignal,
          )
        : await this.serverManager.callTool(
            this.serverName,
            this.originalToolName,
            callArgs,
          );

      const images = result.content
        .filter((item): item is typeof item & { data: string; mimeType: string } =>
          item.type === 'image'
          && typeof item.data === 'string'
          && item.data.length > 0
          && typeof item.mimeType === 'string'
          && item.mimeType.length > 0)
        .map(item => `data:${item.mimeType};base64,${item.data}`);

      // Convert MCP result to ToolResult
      if (result.isError) {
        const errorText = result.content
          .filter(c => c.type === 'text' && c.text)
          .map(c => c.text)
          .join('\n') || 'MCP tool returned an error';
        return this.formatErrorResponse(
          errorText,
          'plugin_error',
          undefined,
          images.length > 0 ? { images } : undefined,
        );
      }

      const contentText = result.content
        .filter(c => c.type === 'text' && c.text)
        .map(c => c.text)
        .join('\n');

      const structuredText = JSON.stringify(result.structuredContent);
      const presentation = presentMCPResult(this.displayName, contentText, result.structuredContent, images.length);
      return this.formatSuccessResponse({
        _mcp: presentation,
        display_content: presentation.warning ?? presentation.summary,
        content: contentText || structuredText || (images.length > 0 ? `Returned ${plural(images.length, 'image attachment')}.` : 'Success'),
        ...(images.length > 0 && { images }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`[MCPTool] ${this.name} execution failed: ${message}`);
      return this.formatErrorResponse(message, 'plugin_error');
    }
  }
}
