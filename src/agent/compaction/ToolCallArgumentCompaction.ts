import type { ToolCall } from '../../types/index.js';
import { parseToolCallArguments } from '../../llm/FunctionCalling.js';
import type { ToolArgumentCompactionPolicy } from '../../tools/BaseTool.js';

const MAX_OUTLINE_ENTRIES = 16;
const MAX_OUTLINE_CHARS = 600;

/** A compact, cross-language declaration outline suitable for a checkpoint. */
export function extractSourceOutline(value: unknown): string {
  const texts: string[] = [];
  const visit = (candidate: unknown) => {
    if (typeof candidate === 'string') texts.push(candidate);
    else if (Array.isArray(candidate)) candidate.forEach(visit);
    else if (candidate && typeof candidate === 'object') Object.values(candidate).forEach(visit);
  };
  visit(value);

  const signatures: Array<{ text: string; rank: number; order: number }> = [];
  const seen = new Set<string>();
  const patterns = [
    // JavaScript / TypeScript declarations.
    /^\s*(?:export\s+(?:default\s+)?)?(?:(?:async\s+)?function|class|interface|type|enum|const|let|var)\s+[A-Za-z_$][\w$]*/,
    // Rust declarations.
    /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|type)\s+[A-Za-z_][\w]*/,
    // Python declarations.
    /^\s*(?:async\s+def|def|class)\s+[A-Za-z_][\w]*/,
    // Go declarations.
    /^\s*(?:func|type)\s+(?:\([^)]*\)\s*)?[A-Za-z_][\w]*/,
    // Indented class/object methods in brace-delimited languages.
    /^\s+(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*(?:get\s+|set\s+)?[A-Za-z_$][\w$]*\s*\([^)]*\)\s*(?::[^={]+)?\s*\{/,
  ];
  for (const text of texts) {
    for (const rawLine of text.split(/\\n|\r?\n/)) {
      const line = rawLine.trim().replace(/\\n/g, ' ').replace(/\s+/g, ' ');
      if (!line || line.length > 240 || !patterns.some(pattern => pattern.test(rawLine))) continue;
      const signature = line.replace(/\s*\{\s*$/, '').slice(0, 160);
      if (seen.has(signature)) continue;
      seen.add(signature);
      const exportedCallable = /^export\s+(?:default\s+)?(?:(?:async\s+)?function|class|interface|type|enum)\b/.test(line)
        || /^pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type)\b/.test(line)
        || /^(?:async\s+def|def|class)\b/.test(line);
      const exportedValue = /^export\s+(?:const|let|var)\b/.test(line);
      const callable = /^(?:(?:async\s+)?function|class|interface|type|enum|(?:async\s+)?def|fn|struct|trait|func)\b/.test(line)
        || /^\s*(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*(?:get\s+|set\s+)?[A-Za-z_$][\w$]*\s*\(/.test(rawLine);
      signatures.push({
        text: signature,
        rank: exportedCallable ? 0 : exportedValue ? 1 : callable ? 2 : 3,
        order: signatures.length,
      });
    }
  }
  return signatures
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, MAX_OUTLINE_ENTRIES)
    .map(item => item.text)
    .join('; ')
    .slice(0, MAX_OUTLINE_CHARS);
}

/** Whether text exists at the path. A `*` segment covers every entry of a list. */
function hasPayload(value: unknown, path: readonly string[]): boolean {
  const [head, ...tail] = path;
  if (head === undefined) return typeof value === 'string' && value.length > 0;
  if (Array.isArray(value)) return head === '*' && value.some(entry => hasPayload(entry, tail));
  return Boolean(value) && typeof value === 'object' && hasPayload((value as Record<string, unknown>)[head], tail);
}

function omitPayload(value: unknown, path: readonly string[]): unknown {
  if (path.length === 0 || !value || typeof value !== 'object') return value;
  const [head, ...tail] = path;
  if (Array.isArray(value)) {
    if (head !== '*') return value;
    const entries = value.map(entry => omitPayload(entry, tail));
    return entries.some((entry, index) => entry !== value[index]) ? entries : value;
  }
  if (!head || !(head in value)) return value;
  const record = value as Record<string, unknown>;
  const current = record[head];
  if (tail.length === 0 && typeof current === 'string') {
    const copy = { ...record };
    delete copy[head];
    return copy;
  }
  const replacement = omitPayload(current, tail);
  if (replacement === current) return value;
  return { ...record, [head]: replacement };
}

export function toolCallHasCompactablePayload(
  call: ToolCall,
  policy: ToolArgumentCompactionPolicy | undefined,
): boolean {
  if (!policy) return false;
  const args = parseToolCallArguments(call.function.arguments as any);
  return policy.payloadPaths.some(path => hasPayload(args, path));
}

/** Omit historical bulk; explanations belong in results, never executable payloads. */
export function compactCompletedToolCall(
  call: ToolCall,
  policy: ToolArgumentCompactionPolicy,
): { call: ToolCall; summary: string } {
  const args = parseToolCallArguments(call.function.arguments as any);
  const outline = extractSourceOutline(args);
  const compacted = policy.payloadPaths.reduce(
    (current, path) => omitPayload(current, path),
    args as unknown,
  );
  return {
    call: {
      ...call,
      function: {
        ...call.function,
        arguments: compacted as Record<string, unknown>,
      },
    },
    summary: 'Historical tool input payload omitted from compacted context; the operation already succeeded. '
      + 'This is not a new call or reusable input. Original arguments remain in the transcript; inspect current files when needed.'
      + (outline ? ` Source outline: ${outline}` : ''),
  };
}
