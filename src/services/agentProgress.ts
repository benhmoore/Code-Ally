import type { Message } from '../types/index.js';
import { parseToolCallArguments } from '../llm/FunctionCalling.js';

function compact(text: string) {
  return text.replace(/\s+/g, ' ').slice(0, 160);
}

/** Summarize observed tool receipts only. Never infer a write from a proposal. */
export function agentProgress(messages: readonly Message[], afterId?: string) {
  // The transcript is a rolling tail. A fixed array offset would lose new
  // activity once the oldest entries roll off during a long delegation.
  if (afterId) messages = messages.slice(messages.findLastIndex(message => message.id === afterId) + 1);
  const calls = new Map<string, { name: string; target: string }>();
  const files = new Set<string>();
  const checks: string[] = [];
  let latest = '';
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      const args = parseToolCallArguments(call.function.arguments) ?? {};
      const name = call.function.name;
      const value = name === 'bash' ? args.command : args.file_path;
      const target = typeof value === 'string' ? value : '';
      calls.set(call.id, { name, target });
      latest = name + ' requested' + (target ? ' ' + compact(target).slice(0, 80) : '');
    }
    for (const [id, status] of Object.entries(message.metadata?.tool_status ?? {})) {
      const call = calls.get(id);
      if (!call) continue;
      const { name, target } = call;
      latest = name + ' ' + status + (target ? ' ' + compact(target).slice(0, 80) : '');
      if (status === 'success' && target && ['apply-patch', 'edit', 'write'].includes(name)) files.add(compact(target));
      if (name === 'bash' && /\b(?:tests?|vitest|pytest|jest|lint|check|tsc|build|biome)\b/i.test(target)) {
        checks.push(status + ' ' + compact(target));
      }
    }
  }
  return {
    latest,
    summary: latest ? [
      'Recorded edits: ' + (files.size ? [...files].slice(-12).join(', ') : 'none'),
      'Recent check commands: ' + (checks.slice(-5).join(' | ') || 'none'),
      'Last activity: ' + latest,
    ].join('\n') : '',
  };
}
