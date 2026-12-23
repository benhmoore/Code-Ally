import { expect, it } from 'vitest';
import type { MCPServerConfig } from '@mcp/MCPConfig.js';
import { connectionProblem } from '@mcp/connectionProblem.js';

const program: MCPServerConfig = { transport: 'stdio', command: 'serve' };
const remote: MCPServerConfig = { transport: 'http', url: 'https://host.test/mcp' };
const failed = (message: string, code = 'ERA_NEGOTIATION_FAILED') => Object.assign(new Error(message), { code });
const NOT_OFFERED = 'Version negotiation failed: the server did not offer pinned protocol version 2026-07-28 via server/discover (no fallback in pin mode)';

it.each([
  [failed('spawn serve ENOENT', 'ENOENT'), program, 'The program "serve" was not found. Install it, or correct the command.'],
  [failed('spawn serve EACCES', 'EACCES'), program, 'The program "serve" may not be run. Check its permissions, or correct the command.'],
  [failed('Version negotiation failed: the connection closed during the server/discover probe'), program, 'The program "serve" ended before it answered. Check its arguments and settings.'],
  [failed(NOT_OFFERED), program, 'The server does not offer version 2026-07-28 of MCP, which Ally needs. Update it.'],
  [failed(NOT_OFFERED), remote, 'The server does not offer version 2026-07-28 of MCP, which Ally needs. Update it, or check the URL.'],
  [failed('Version negotiation probe failed: fetch failed'), remote, 'Nothing answers at host.test. Check that the server is running and the URL is right.'],
  [new Error('Something else'), remote, 'Something else'],
])('puts %s in words', (error, config, problem) => expect(connectionProblem(error, config, '2026-07-28')).toBe(problem));
