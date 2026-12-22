import type { Message } from '../types/index.js';
import { parsePatch } from 'diff';
import { parseToolCallArguments } from '../llm/FunctionCalling.js';
import { formatDuration } from '../ui/utils/timeUtils.js';
import { combineFileDiffs } from '../utils/diffUtils.js';
import { editTargets, isFileEditTool } from '../utils/editTargets.js';

const MAX_FILES = 40;
const MAX_CHECKS = 8;
const MAX_COMMAND_LENGTH = 500;
/** Small enough to review inline. A larger change is better read selectively. */
const MAX_DIFF_CHARS = 8000;

function compact(text: string, max = 80) {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

interface FileChange {
  additions: number;
  deletions: number;
  /** False when an edit to the file has no recorded diff. */
  counted: boolean;
}

export interface AgentRunFacts {
  durationMs: number;
  /** Size of the agent's conversation when it finished. */
  contextTokens?: number;
}

/** Summarize observed tool receipts only. Never infer a write from a proposal. */
export function agentProgress(messages: readonly Message[], afterId?: string, facts?: AgentRunFacts) {
  // The transcript is a rolling tail. A fixed array offset would lose new
  // activity once the oldest entries roll off during a long delegation.
  if (afterId) messages = messages.slice(messages.findLastIndex(message => message.id === afterId) + 1);
  const calls = new Map<string, { name: string; target: string; edited: string[]; args: Record<string, unknown> }>();
  const files = new Map<string, FileChange>();
  const diffs: Array<{ label: string; diff: string }> = [];
  const checks: string[] = [];
  let latest = '';
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) {
      const args = parseToolCallArguments(call.function.arguments) ?? {};
      const name = call.function.name;
      const edited = editTargets(name, args);
      const value = name === 'bash' ? args.command : edited.length ? edited.join(', ') : args.file_path;
      const target = typeof value === 'string' ? value : '';
      calls.set(call.id, { name, target, edited, args });
      latest = name + ' requested' + (target ? ' ' + compact(target) : '');
    }
    for (const [id, status] of Object.entries(message.metadata?.tool_status ?? {})) {
      const call = calls.get(id);
      if (!call) continue;
      const { name, target } = call;
      latest = name + ' ' + status + (target ? ' ' + compact(target) : '');
      if (status === 'success' && isFileEditTool(name)) {
        recordEdits(call, message.metadata?.tool_result?.[id]?.diff, files, diffs);
      }
      if (name === 'bash' && /\b(?:tests?|vitest|pytest|jest|lint|check|tsc|build|biome)\b/i.test(target)) {
        checks.push(status + ' ' + compact(target, MAX_COMMAND_LENGTH));
      }
    }
  }
  if (!latest) return { latest, summary: '' };

  const listed = [...files].slice(-MAX_FILES).map(([file, change]) =>
    `- ${file}` + (change.counted ? ` +${change.additions} -${change.deletions}` : ''));
  if (files.size > MAX_FILES) listed.unshift(`- …and ${files.size - MAX_FILES} earlier files`);
  const complete = [...files.values()].every(change => change.counted);
  const diff = complete && diffs.length ? combineFileDiffs(diffs) : '';
  return {
    latest,
    summary: [
      '',
      'Recorded by Ally from this run:',
      ...(facts ? ['Time: ' + formatDuration(facts.durationMs) + ', ' + calls.size + ' tool call' + (calls.size === 1 ? '' : 's')
        + (facts.contextTokens ? ', about ' + facts.contextTokens.toLocaleString('en-US') + ' tokens of context' : '')] : []),
      ...(files.size ? ['Files edited with edit tools:', ...listed] : ['Files edited with edit tools: none']),
      ...(checks.length ? ['Latest check commands:', ...checks.slice(-MAX_CHECKS).map(check => '- ' + check)] : ['Check commands: none']),
      'Last activity: ' + latest,
      ...(diff && diff.length <= MAX_DIFF_CHARS ? ['Edits, in the order made:', '```diff', diff.trimEnd(), '```'] : []),
      ...(files.size && (!diff || diff.length > MAX_DIFF_CHARS) ? ['The edits are not included here. Review the listed files directly.'] : []),
    ].join('\n'),
  };
}

function recordEdits(
  call: { name: string; edited: string[]; args: Record<string, unknown> },
  diff: string | undefined,
  files: Map<string, FileChange>,
  diffs: Array<{ label: string; diff: string }>
): void {
  const patches = diff ? splitFiles(diff) : [];
  call.edited.forEach((file, index) => {
    const change = files.get(file) ?? { additions: 0, deletions: 0, counted: true };
    files.delete(file);
    files.set(file, change);
    const patch = patches.length === call.edited.length ? patches[index] : undefined;
    if (patch) {
      change.additions += patch.additions;
      change.deletions += patch.deletions;
      diffs.push({ label: file, diff: patch.text });
    } else if (call.name === 'write' && typeof call.args.content === 'string') {
      // A new file has no stored diff; its content is the whole change.
      const lines = call.args.content.replace(/\n$/, '').split('\n');
      change.additions += lines.length;
      diffs.push({ label: file, diff: ['--- a', '+++ b', `@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => '+' + line)].join('\n') });
    } else {
      change.counted = false;
    }
  });
}

function splitFiles(diff: string) {
  try {
    return parsePatch(diff).filter(file => file.hunks.length).map(file => {
      const body = file.hunks.flatMap(hunk => [
        `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines,
      ]);
      const changed = file.hunks.flatMap(hunk => hunk.lines);
      return {
        additions: changed.filter(line => line.startsWith('+')).length,
        deletions: changed.filter(line => line.startsWith('-')).length,
        text: ['--- a', '+++ b', ...body].join('\n'),
      };
    });
  } catch {
    return [];
  }
}
