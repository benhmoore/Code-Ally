/**
 * MCPServerSpec - Single source of truth for authoring MCP server configs.
 *
 * Every path that turns user/plugin input into an {@link MCPServerConfig}
 * (the `/mcp add` command, the setup wizard, JSON import, plugin loading)
 * funnels through the pure functions here so parsing, normalization, and
 * validation behave identically everywhere.
 *
 * Nothing in this module performs I/O — it transforms values and reports
 * structured errors/warnings. Persistence and connection live in
 * {@link MCPServerManager}.
 */

import type { MCPServerConfig } from './MCPConfig.js';
import { formatError } from '../utils/errorUtils.js';
import { shellWords } from '../utils/shellWords.js';
import { expandHome } from '../utils/pathUtils.js';

/** Successful parse: a normalized config plus any non-fatal advisories. */
export interface ParseSuccess {
  ok: true;
  config: MCPServerConfig;
  warnings: string[];
}

/** Failed parse: one or more human-readable reasons. */
export interface ParseFailure {
  ok: false;
  errors: string[];
  warnings: string[];
}

export type ParseResult = ParseSuccess | ParseFailure;

/** Result of importing a payload that may contain multiple servers. */
export interface ImportResult {
  /** Successfully parsed servers, keyed by name. */
  servers: Record<string, MCPServerConfig>;
  /** Per-server failures, keyed by name. */
  errors: Record<string, string[]>;
  /** Per-server advisories, keyed by name. */
  warnings: Record<string, string[]>;
}

/**
 * Commands that are runtimes/launchers rather than the server itself: invoking
 * them with no arguments drops into a REPL (or does nothing) and never speaks
 * MCP, which manifests as a connection timeout. A stdio config using one of
 * these with empty args is treated as broken.
 */
const PACKAGE_RUNNERS = new Set([
  'npx', 'npx.cmd',
  'bunx', 'bun',
  'pnpx', 'pnpm', 'pnpm.cmd',
  'yarn',
  'uvx', 'uv',
  'node', 'node.exe',
  'deno',
  'python', 'python3', 'python.exe',
]);

/** Transports the spec layer understands. */
const KNOWN_TRANSPORTS = new Set(['stdio', 'http']);
const unsupported = (type: unknown): string => `A server of type "${String(type)}" cannot be used. The types are stdio and http`;

/**
 * Normalize the many spellings of a transport/type field down to our canonical
 * three. Returns undefined for an unrecognized value so callers can report it.
 */
function normalizeTransport(value: unknown): MCPServerConfig['transport'] | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  switch (v) {
    case 'stdio':
      return 'stdio';
    case 'http':
    case 'https':
    case 'streamable-http':
    case 'streamablehttp':
    case 'streamable_http':
      return 'http';
    default:
      return undefined;
  }
}

/** True when every entry of a record is a string. */
function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every(v => typeof v === 'string');
}

/**
 * Parse a single server in the *universal* MCP JSON shape — the object every
 * server README and Claude Desktop config uses:
 *
 *   { "command": "npx", "args": ["-y", "pkg"], "env": { "K": "v" } }
 *   { "url": "https://host/mcp", "type": "http", "headers": { ... } }
 *
 * Aliases are normalized (`type` ↔ `transport`, http spellings), transport is
 * inferred from `url` vs `command` when absent, and the result is run through
 * {@link validateConfig}. Returns a normalized {@link MCPServerConfig} or the
 * list of reasons it could not be accepted.
 */
export function parseServerObject(raw: unknown): ParseResult {
  const warnings: string[] = [];
  const errors: string[] = [];

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, errors: ['A server has to be described by a JSON object'], warnings };
  }

  const obj = raw as Record<string, unknown>;

  // Resolve transport: explicit `transport`, then `type`, then inference.
  let transport: MCPServerConfig['transport'] | undefined;
  const transportField = obj.transport ?? obj.type;
  if (transportField !== undefined) {
    transport = normalizeTransport(transportField);
    if (!transport) {
      errors.push(unsupported(transportField));
    }
  }
  if (!transport) {
    if (typeof obj.url === 'string') {
      transport = 'http';
    } else if (typeof obj.command === 'string') {
      transport = 'stdio';
    }
  }
  if (!transport) {
    // Could not determine; default to stdio so validation produces the
    // actionable "needs a command" message rather than a vague one.
    transport = 'stdio';
  }

  const config: MCPServerConfig = { transport };

  if (transport === 'stdio') {
    if (obj.command !== undefined) {
      if (typeof obj.command !== 'string') {
        errors.push('The command must be text');
      } else {
        config.command = obj.command;
      }
    }
    if (obj.args !== undefined) {
      if (!Array.isArray(obj.args) || !obj.args.every(a => typeof a === 'string')) {
        errors.push('The arguments (args) must be a list of texts');
      } else {
        config.args = obj.args as string[];
      }
    }
    if (obj.env !== undefined) {
      if (!isStringRecord(obj.env)) {
        errors.push('The environment (env) must give a text for every name');
      } else {
        config.env = obj.env;
      }
    }
  } else {
    if (obj.url !== undefined) {
      if (typeof obj.url !== 'string') {
        errors.push('The URL must be text');
      } else {
        config.url = obj.url;
      }
    }
    if (obj.headers !== undefined) {
      if (!isStringRecord(obj.headers)) {
        errors.push('The headers must give a text for every name');
      } else {
        config.headers = obj.headers;
      }
    }
    if (obj.oauth !== undefined) {
      const { clientId, callbackPort } = (obj.oauth ?? {}) as Record<string, unknown>;
      if (clientId !== undefined && (typeof clientId !== 'string' || !clientId.trim())) {
        errors.push('The OAuth client (oauth.clientId) must be text');
      } else if (
        callbackPort !== undefined &&
        !(typeof callbackPort === 'number' && Number.isInteger(callbackPort) && callbackPort > 0 && callbackPort < 65536)
      ) {
        errors.push('The OAuth port (oauth.callbackPort) must be a port number');
      } else {
        config.oauth = {
          ...(typeof clientId === 'string' && { clientId }),
          ...(typeof callbackPort === 'number' && { callbackPort }),
        };
      }
    }
  }

  // Optional booleans — accept real booleans or the strings "true"/"false".
  for (const key of ['enabled', 'autoStart', 'requiresConfirmation'] as const) {
    const value = obj[key];
    if (value === undefined) continue;
    if (typeof value === 'boolean') {
      config[key] = value;
    } else if (value === 'true' || value === 'false') {
      config[key] = value === 'true';
    } else {
      errors.push(`${key} must be true or false`);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  // Semantic validation (required fields, runner-with-no-args, URL validity).
  const semantic = validateConfig(config);
  warnings.push(...semantic.warnings);
  if (semantic.errors.length > 0) {
    return { ok: false, errors: semantic.errors, warnings };
  }

  return { ok: true, config, warnings };
}

/**
 * Parse an import payload that may carry several servers. Accepts the standard
 * Claude Desktop wrapper (`{ "mcpServers": { ... } }`), our native wrapper
 * (`{ "servers": { ... } }`), or a single bare server object (in which case
 * `fallbackName` supplies the key).
 */
export function parseImportPayload(raw: unknown, fallbackName?: string): ImportResult {
  const result: ImportResult = { servers: {}, errors: {}, warnings: {} };

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    result.errors['_'] = ['The servers have to be described by a JSON object'];
    return result;
  }

  const obj = raw as Record<string, unknown>;
  const wrapper = (obj.mcpServers ?? obj.servers) as unknown;

  let entries: Record<string, unknown>;
  if (wrapper !== undefined) {
    if (typeof wrapper !== 'object' || wrapper === null || Array.isArray(wrapper)) {
      result.errors['_'] = ['"mcpServers" must be an object with a server for every name'];
      return result;
    }
    entries = wrapper as Record<string, unknown>;
  } else if (typeof obj.command === 'string' || typeof obj.url === 'string') {
    // A single bare server object — needs a name from the caller.
    const name = fallbackName?.trim();
    if (!name) {
      result.errors['_'] = ['A name is required for this server'];
      return result;
    }
    entries = { [name]: obj };
  } else {
    result.errors['_'] = [
      'There is no server in it. Expected {"mcpServers": {…}}, or one server with a command or a url',
    ];
    return result;
  }

  for (const [name, def] of Object.entries(entries)) {
    const parsed = parseServerObject(def);
    if (parsed.ok) {
      result.servers[name] = parsed.config;
      if (parsed.warnings.length > 0) result.warnings[name] = parsed.warnings;
    } else {
      result.errors[name] = parsed.errors;
      if (parsed.warnings.length > 0) result.warnings[name] = parsed.warnings;
    }
  }

  return result;
}

/**
 * Parse the `/mcp add` `key=value` token syntax into a config. Unlike a naive
 * switch, this supports every field — including `args`, `env`, and `headers` —
 * and reports unknown keys as errors instead of silently dropping them.
 *
 *   command=npx args=-y,@modelcontextprotocol/server-memory autoStart=true
 *   env=GITHUB_TOKEN=ghp_xxx
 *   header=Authorization=Bearer xyz
 *
 * `args` accepts a comma-separated list and may be repeated (values append).
 * `env`/`header` take `NAME=VALUE` and may be repeated.
 */
export function parseKeyValuePairs(tokens: string[]): ParseResult {
  const raw: Record<string, unknown> = {};
  const args: string[] = [];
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  const unknown: string[] = [];
  const malformed: string[] = [];
  let sawArgs = false;
  let sawEnv = false;
  let sawHeaders = false;

  for (const token of tokens) {
    const eqIdx = token.indexOf('=');
    if (eqIdx === -1) {
      malformed.push(token);
      continue;
    }
    const key = token.slice(0, eqIdx).trim();
    const value = token.slice(eqIdx + 1);

    switch (key) {
      case 'transport':
      case 'type':
      case 'command':
      case 'url':
        raw[key] = value;
        break;
      case 'args':
        sawArgs = true;
        args.push(...value.split(',').map(a => a.trim()).filter(a => a.length > 0));
        break;
      case 'env':
      case 'header':
      case 'headers': {
        const sep = value.indexOf('=');
        if (sep === -1) {
          malformed.push(token);
          break;
        }
        const name = value.slice(0, sep).trim();
        const val = value.slice(sep + 1);
        if (key === 'env') {
          sawEnv = true;
          env[name] = val;
        } else {
          sawHeaders = true;
          headers[name] = val;
        }
        break;
      }
      case 'autoStart':
      case 'requiresConfirmation':
      case 'enabled':
        raw[key] = value;
        break;
      default:
        unknown.push(key);
    }
  }

  const warnings: string[] = [];
  const errors: string[] = [];
  if (unknown.length > 0) {
    errors.push(`Unknown option: ${unknown.join(', ')}`);
  }
  if (malformed.length > 0) {
    errors.push(`Expected key=value but got: ${malformed.join(', ')}`);
  }
  if (sawArgs) raw.args = args;
  if (sawEnv) raw.env = env;
  if (sawHeaders) raw.headers = headers;

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  return parseServerObject(raw);
}

const KEY_VALUE = /^(command|args|url|transport|type|env|headers?|autoStart|requiresConfirmation|enabled)=/;

/**
 * Where a server is, however someone has it at hand: a URL, the command that
 * starts it, JSON from its documentation, or `key=value` pairs. Variables in
 * front of a command are its environment, as in a shell.
 */
export function parseServerText(text: string): ParseResult {
  const typed = text.trim();
  // Another scheme is a URL too, which says that it cannot be used.
  if (/^[a-z][\w+.-]*:\/\//i.test(typed)) return parseServerObject({ url: typed });
  try {
    if (typed.startsWith('{')) {
      const described = JSON.parse(typed) as Record<string, unknown>;
      // Documentation gives servers with a name each. This one has its name already.
      const named = described.mcpServers ?? described.servers;
      if (typeof named !== 'object' || named === null) return parseServerObject(described);
      const servers = Object.values(named);
      return servers.length === 1 ? parseServerObject(servers[0])
        : { ok: false, errors: [`There are ${servers.length} servers in it. Add them with "Import JSON" in /mcp`], warnings: [] };
    }
    const words = shellWords(typed);
    if (words[0] && KEY_VALUE.test(words[0])) return parseKeyValuePairs(words);
    const first = words.findIndex(word => !/^[A-Za-z_]\w*=/.test(word));
    const [command, ...args] = first < 0 ? [] : words.slice(first).map(expandHome);
    const env = Object.fromEntries(words.slice(0, first < 0 ? words.length : first).map(word => {
      const at = word.indexOf('=');
      return [word.slice(0, at), word.slice(at + 1)];
    }));
    return parseServerObject({ command, args, ...(Object.keys(env).length && { env }) });
  } catch (error) {
    return { ok: false, errors: [error instanceof SyntaxError ? `That is not valid JSON: ${error.message}` : formatError(error)], warnings: [] };
  }
}

/**
 * Semantic validation of an already-shaped config. This is the gate that
 * prevents broken servers from being persisted, and is invoked both by the
 * parsers above and at the {@link MCPServerManager} boundary.
 */
export function validateConfig(config: MCPServerConfig): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!KNOWN_TRANSPORTS.has(config.transport)) {
    errors.push(unsupported(config.transport));
    return { errors, warnings };
  }

  if (config.transport === 'stdio') {
    const command = typeof config.command === 'string' && config.command.trim();
    if (!command) {
      errors.push('Enter a URL or the command that starts the server');
    } else {
      const base = basename(command);
      const args = config.args ?? [];
      if (PACKAGE_RUNNERS.has(base) && args.length === 0) {
        errors.push(
          `"${command}" only launches other programs. Say which one, such as the package of the server`
        );
      }
    }
    if (config.url) {
      warnings.push('The URL is not used, because a command starts this server');
    }
  } else {
    const url = typeof config.url === 'string' && config.url.trim();
    if (!url) {
      errors.push('This type of server needs a URL');
    } else {
      try {
        // It would encode the spaces and take what was typed after the address for a part of it.
        if (/\s/.test(url)) throw new TypeError('Invalid URL');
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          errors.push(`The URL must start with http:// or https://, not ${parsed.protocol}`);
        }
      } catch {
        errors.push(`"${url}" is not a URL`);
      }
    }
    if (config.command) {
      warnings.push('The command is not used, because the server has a URL');
    }
  }

  return { errors, warnings };
}

/** Whether credentials can be sent to this URL without crossing a network in the clear. */
export function isSecureOrLoopback(url: URL): boolean {
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
  );
}

const GENERIC_HOST_LABELS = new Set(['mcp', 'api', 'www', 'app', 'server', 'co', 'com', 'org', 'net', 'ac', 'gov']);

/** Suggest a server name from its URL host or launch command, e.g. `mcp.linear.app` → `linear`. */
export function deriveServerName(config: MCPServerConfig): string {
  let source: string | undefined;
  if (config.transport === 'http') {
    const { hostname } = new URL(config.url ?? '');
    const labels = hostname.split('.');
    source = /^[\d.]+$|^\[/.test(hostname)
      ? 'local'
      : (labels.slice(0, -1).findLast(label => !GENERIC_HOST_LABELS.has(label)) ?? labels[0]);
  } else {
    const target = config.args?.find(arg => !arg.startsWith('-')) ?? config.command ?? '';
    source = basename(target)
      .replace(/(?<=.)@.*$/, '')
      .replace(/\.[cm]?[jt]s$|\.py$/, '')
      .replace(/^(mcp-server|server|mcp)-|-(mcp-server|mcp|server)$/g, '');
  }
  const name = (source ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return name || 'server';
}

/** Last path segment of a command, handling both / and \ separators. */
function basename(command: string): string {
  const normalized = command.replace(/\\/g, '/');
  const segment = normalized.slice(normalized.lastIndexOf('/') + 1);
  return segment;
}
