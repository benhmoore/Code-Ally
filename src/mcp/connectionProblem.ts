/** Why a server could not be reached and what to do about it, in place of what the protocol library says. */
import type { MCPServerConfig } from './MCPConfig.js';

const codeOf = (error: unknown): unknown => (error as { code?: unknown } | undefined)?.code;

export function connectionProblem(error: unknown, config: MCPServerConfig, protocolVersion: string): string {
  const message = error instanceof Error ? error.message : String(error);
  const program = `"${config.command}"`;
  switch (codeOf(error)) {
    case 'ENOENT': return `The program ${program} was not found. Install it, or correct the command.`;
    case 'EACCES': return `The program ${program} may not be run. Check its permissions, or correct the command.`;
    case 'ERA_NEGOTIATION_FAILED': break;
    default: return message;
  }
  // The library has one code for all of these, and tells them apart in its message only.
  if (/connection closed/.test(message)) {
    return config.command
      ? `The program ${program} ended before it answered. Check its arguments and settings.`
      : 'The server closed the connection before it answered. Check the URL.';
  }
  if (/fetch failed/.test(message)) return `Nothing answers at ${new URL(config.url!).host}. Check that the server is running and the URL is right.`;
  return `The server does not offer version ${protocolVersion} of MCP, which Ally needs. Update it${config.url ? ', or check the URL' : ''}.`;
}
