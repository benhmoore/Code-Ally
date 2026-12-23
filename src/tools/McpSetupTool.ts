/**
 * McpSetupTool - Connect a new MCP server and save it to the user's profile
 *
 * Secrets never pass through the model: it names the headers or environment
 * variables a server needs, and the user enters the values in a private form.
 */

import { BaseTool, FormCancelledError } from './BaseTool.js';
import { ToolCapability } from './ToolCapability.js';
import type { FormField, FunctionDefinition, ToolExecutionContext, ToolResult } from '../types/index.js';
import type { ActivityStream } from '../services/ActivityStream.js';
import type { MCPServerConfig } from '../mcp/MCPConfig.js';
import type { MCPServerSecrets } from '../mcp/MCPCredentialStore.js';
import { deriveServerName, isSecureOrLoopback, parseServerObject } from '../mcp/MCPServerSpec.js';
import { addAndConnectServer } from '../mcp/serverActions.js';
import { formatError } from '../utils/errorUtils.js';
import { InteractionUnavailableError } from '../services/RunPolicyManager.js';
import { plural, joined } from '../utils/format.js';

const MAX_LISTED_TOOLS = 40;
const SERVER_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;
const ENV_NAME = /^[a-z_][a-z0-9_]*$/i;

interface McpSetupArgs {
  name?: string;
  url?: string;
  command?: string;
  args?: string[];
  secret_headers?: string[];
  secret_env?: string[];
  oauth_client_id?: string;
  oauth_callback_port?: number;
  oauth_client_secret?: boolean;
  auto_start?: boolean;
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function resolveRequest(args: McpSetupArgs): { name: string; config: MCPServerConfig } | { error: string } {
  if (Boolean(args.url) === Boolean(args.command)) return { error: 'Provide either url or command' };
  if (args.url) {
    if (args.args?.length || args.secret_env?.length) return { error: 'args and secret_env apply only to command' };
  } else if (args.secret_headers?.length || args.oauth_client_id || args.oauth_callback_port || args.oauth_client_secret) {
    return { error: 'secret_headers and oauth settings apply only to url' };
  }
  if (args.oauth_client_secret && !args.oauth_client_id) return { error: 'oauth_client_secret requires oauth_client_id' };
  const badHeader = args.secret_headers?.find(header => !HEADER_NAME.test(header));
  if (badHeader !== undefined) return { error: `Invalid header name: ${badHeader}` };
  const badVariable = args.secret_env?.find(variable => !ENV_NAME.test(variable));
  if (badVariable !== undefined) return { error: `Invalid environment variable name: ${badVariable}` };

  const oauth = args.oauth_client_id || args.oauth_callback_port
    ? { clientId: args.oauth_client_id, callbackPort: args.oauth_callback_port }
    : undefined;
  const parsed = parseServerObject({
    ...(args.url ? { url: args.url.trim(), ...(oauth && { oauth }) } : { command: args.command, args: args.args ?? [] }),
    enabled: true,
    requiresConfirmation: true,
    autoStart: args.auto_start === true,
  });
  if (!parsed.ok) return { error: parsed.errors.join('; ') };
  if (parsed.config.url) {
    const url = new URL(parsed.config.url);
    if (url.username || url.password) return { error: 'Remove the credentials from the URL and use secret_headers' };
    if (!isSecureOrLoopback(url)) return { error: 'Remote servers must use https' };
  }
  const name = args.name?.trim() || deriveServerName(parsed.config);
  if (!SERVER_NAME.test(name)) return { error: 'name may contain only letters, numbers, hyphens and underscores' };
  return { name, config: parsed.config };
}

export class McpSetupTool extends BaseTool {
  readonly name = 'mcp-setup';
  readonly displayName = 'Set up MCP server';
  readonly description =
    "Connect an MCP server from its URL or launch command and save it to the user's profile. " +
    'Use when the user asks to add or connect one. OAuth servers open the browser to sign in. ' +
    'If given a documentation or repository page, read it with web-fetch first and pass the endpoint or command it documents. ' +
    'Never ask for or pass secret values: name them in secret_headers or secret_env and the user is prompted privately.';
  readonly capabilities = [ToolCapability.Network, ToolCapability.AppStateWrite, ToolCapability.RemoteEffect] as const;
  readonly mainAgentOnly = true;

  constructor(activityStream: ActivityStream) {
    super(activityStream);
  }

  capabilitiesFor(args: Record<string, any>): readonly ToolCapability[] {
    return args.command ? [...this.capabilities, ToolCapability.ShellExec] : this.capabilities;
  }

  /** A local server runs its launch command, so review it as one. */
  getShellCommand(args: Record<string, any>): string | null {
    if (typeof args.command !== 'string' || !args.command) return null;
    const rest = Array.isArray(args.args) ? args.args.map(String) : [];
    return [args.command, ...rest].map(shellQuote).join(' ');
  }

  /** A failed remote setup is rolled back. A local command may have had other effects. */
  effectOutcomeFor(args: Record<string, any>, result: ToolResult): 'succeeded' | 'failed' | 'unknown' {
    return !result.success && args.url ? 'failed' : super.effectOutcomeFor(args, result);
  }

  getFunctionDefinition(): FunctionDefinition {
    const strings = (description: string) => ({ type: 'array' as const, items: { type: 'string' as const }, description });
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Streamable HTTP endpoint. Use this or command.' },
            command: { type: 'string', description: 'Executable for a local stdio server, e.g. npx.' },
            args: strings('Arguments for command.'),
            name: { type: 'string', description: 'Short server name. Derived from the URL or package by default.' },
            secret_headers: strings('Header names whose values the user enters privately, e.g. Authorization for an API key.'),
            secret_env: strings('Environment variable names whose values the user enters privately.'),
            oauth_client_id: {
              type: 'string',
              description: 'Pre-registered OAuth client ID, only for servers without dynamic client registration.',
            },
            oauth_callback_port: {
              type: 'integer',
              description: 'Fixed port when the registered redirect URI is http://127.0.0.1:<port>/callback.',
            },
            oauth_client_secret: { type: 'boolean', description: 'Prompt the user for the client secret.' },
            auto_start: { type: 'boolean', description: 'Connect on every launch (default false). Set only if requested.' },
          },
          required: [],
        },
      },
    };
  }

  validateArgs(args: Record<string, unknown>): { valid: boolean; error?: string; error_type?: string } | null {
    const request = resolveRequest(args as McpSetupArgs);
    return 'error' in request ? { valid: false, error: request.error, error_type: 'validation_error' } : null;
  }

  async validateBeforePermission(args: McpSetupArgs, context?: ToolExecutionContext): Promise<ToolResult | null> {
    const request = resolveRequest(args);
    if ('error' in request) return this.formatErrorResponse(request.error, 'validation_error');
    const manager = this.getExecutionRegistry(context).get('mcp_server_manager');
    if (!manager) return this.formatErrorResponse('MCP server management not available', 'system_error');
    if (!manager.getServerConfig(request.name)) return null;
    return this.formatErrorResponse(
      `An MCP server named '${request.name}' already exists`,
      'validation_error',
      `The user can run /mcp start ${request.name} to connect it, or choose a different name.`
    );
  }

  protected async executeImpl(args: McpSetupArgs): Promise<ToolResult> {
    this.captureParams(args);
    const invalid = await this.validateBeforePermission(args);
    if (invalid) return invalid;
    const request = resolveRequest(args);
    if ('error' in request) return this.formatErrorResponse(request.error, 'validation_error');
    const { name, config } = request;

    try {
      const secrets = await this.requestSecrets(name, args);
      const tools = await addAndConnectServer(
        this.getExecutionRegistry(),
        name,
        config,
        secrets,
        this.currentAbortSignal
      );
      const listed = tools.slice(0, MAX_LISTED_TOOLS);
      const omitted = tools.length - listed.length;
      return this.formatSuccessResponse({
        display_content: joined(`Connected '${name}'`, plural(tools.length, 'tool')),
        content: [
          `Connected '${name}' and saved it to the user's profile. ${plural(tools.length, 'tool')} available from the next step:`,
          ...listed.map(tool => `- ${tool}`),
          ...(omitted > 0 ? [`- ...and ${omitted} more`] : []),
          'If a tool definition is not loaded, load it with tool-search. Tool calls ask for confirmation.',
          config.autoStart
            ? 'It connects automatically on launch.'
            : `It does not start automatically. In later sessions the user can run /mcp start ${name}.`,
        ].join('\n'),
      });
    } catch (error) {
      if (error instanceof FormCancelledError) {
        return this.formatErrorResponse('The user canceled setup. Nothing was saved.', 'form_cancelled');
      }
      if (error instanceof InteractionUnavailableError) {
        return this.formatErrorResponse(
          'This server needs a secret, but Ally cannot show a private form in this run.',
          'permission_error',
          'In Allow-all mode, ask the user to switch to Auto or Manual mode and retry.'
        );
      }
      return this.formatErrorResponse(
        `${formatError(error)}. Nothing was saved.`,
        'system_error',
        args.url
          ? 'Check the server documentation with web-fetch. The URL may be a web page rather than the MCP endpoint, the server may need an API key (secret_headers) or a pre-registered client (oauth_client_id), or it may not support MCP 2026-07-28, the only revision Ally supports.'
          : 'Check the command, arguments and required environment variables (secret_env) in the server documentation. The server must support MCP 2026-07-28.'
      );
    }
  }

  private async requestSecrets(name: string, args: McpSetupArgs): Promise<MCPServerSecrets> {
    const headers = args.secret_headers ?? [];
    const env = args.secret_env ?? [];
    const field = (key: string, label: string, description: string): FormField => ({
      name: key,
      type: 'string',
      label,
      description,
      required: true,
      secret: true,
    });
    const destination = args.url ? new URL(args.url).host : args.command;
    const fields = [
      ...headers.map(header => field(`header:${header}`, header, `Value of the ${header} header sent to ${destination}`)),
      ...env.map(variable => field(`env:${variable}`, variable, `Value of ${variable} passed to ${destination}`)),
      ...(args.oauth_client_secret
        ? [field('oauth', 'Client secret', `OAuth client secret for ${args.oauth_client_id}`)]
        : []),
    ];
    if (fields.length === 0) return {};
    const values = await this.requestForm({
      title: `Credentials for ${name}`,
      description: 'Stored encrypted in your profile. Not shared with the model.',
      fields,
    });
    const value = (key: string) => String(values[key] ?? '').trim();
    const collect = (prefix: string, names: string[], format = (_name: string, text: string) => text) =>
      Object.fromEntries(names.map(item => [item, format(item, value(`${prefix}:${item}`))]));
    return {
      ...(headers.length > 0 && {
        // People usually paste the bare key.
        headers: collect('header', headers, (header, text) =>
          header.toLowerCase() === 'authorization' && !/\s/.test(text) ? `Bearer ${text}` : text
        ),
      }),
      ...(env.length > 0 && { env: collect('env', env) }),
      ...(args.oauth_client_secret && { oauthClientSecret: value('oauth') }),
    };
  }

  formatSubtext(args: Record<string, any>): string | null {
    return args.url ?? this.getShellCommand(args);
  }

  getSubtextParameters(): string[] {
    return ['url', 'command', 'args'];
  }
}
