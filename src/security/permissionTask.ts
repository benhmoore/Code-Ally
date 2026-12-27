import { MAX_PERMISSION_REVIEW_BYTES } from './PermissionReviewLimits.js';
import type { Message } from '../types/index.js';
import type { SemanticCheckpointState } from '../agent/compaction/types.js';
import { isActualUserMessage } from '../utils/messagePersistence.js';

/** Exact human authority only. An oversize archive requires human review. */
export function permissionAuthority(
  transcript: readonly Message[],
  checkpoint?: SemanticCheckpointState,
  limit = MAX_PERMISSION_REVIEW_BYTES,
): { humanTask: string; latestDirection?: string } | undefined {
  const parts: string[] = [];
  const seen = new Set<string>();
  let length = 0;
  const append = (text: string, ids: readonly string[]): boolean => {
    if (ids.length && ids.every(id => seen.has(id))) return true;
    for (const id of ids) seen.add(id);
    if (!text.trim()) return true;
    length += text.length + (parts.length ? 1 : 0);
    if (length > limit) return false;
    parts.push(text);
    return true;
  };
  for (const direction of checkpoint?.userDirections ?? []) {
    if (!append(direction.text, direction.sourceMessageIds)) return undefined;
  }
  for (const message of transcript) {
    if (!isActualUserMessage(message)) continue;
    if (!append(message.metadata?.submittedContent ?? message.content, message.id ? [message.id] : [])) return undefined;
  }
  return parts.length ? { humanTask: parts.join('\n'), latestDirection: parts.length > 1 ? parts.at(-1) : undefined } : undefined;
}
