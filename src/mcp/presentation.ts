import { stripVTControlCharacters } from 'node:util';
import type { MCPPresentation } from '../types/index.js';

function compact(value: string): string {
  const text = stripVTControlCharacters(value.slice(0, 4096)).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  return text.length > 120 ? text.slice(0, 119) + '…' : text;
}

function looksLikeJson(text: string): boolean {
  return text.startsWith('{') || text.startsWith('[');
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function count(n: number, noun: string) {
  return n + ' ' + noun + (n === 1 ? '' : 's');
}

// Some servers return JSON only as a text block. Never parse unbounded text,
// expose arbitrary fields, or infer the effects of a tool from its name.
export function presentMCPResult(label: string, readOnly: boolean, content: string,
  structured?: unknown, images = 0): MCPPresentation {
  let data = structured;
  const text = content.trimStart();
  const looksStructured = looksLikeJson(text);
  if (data === undefined && looksStructured && text.length <= 256 * 1024) {
    try { data = JSON.parse(text); } catch { /* Incomplete payload, keep details for expansion. */ }
  }
  const object = record(data) ? data : {};
  const parts: string[] = [];
  const alerts: string[] = [];
  for (const key of ['error', 'errors', 'warning', 'warnings', 'refusals']) {
    const value = object[key];
    if (!value || (Array.isArray(value) && !value.length)) continue;
    const item = Array.isArray(value) ? value[0] : value;
    const message = record(item) ? item.message ?? item.reason : item;
    const title = key.startsWith('warn') ? 'Warning' : key === 'refusals' ? 'Refusal' : 'Error';
    alerts.push(title + (typeof message === 'string' && !looksLikeJson(message.trimStart()) ? ' · ' + compact(message) : ' reported'));
  }
  const outcome = object.outcome ?? object.status;
  if (typeof outcome === 'string' && outcome.trim()) {
    if (/^(failed|error|partial|refused|denied|blocked|cancelled|canceled)$/i.test(outcome.trim())) alerts.push(compact(outcome));
    else parts.push(compact(outcome));
  }
  if (object.success === false || object.ok === false) alerts.push('Reported failure');
  const changed = object.changed;
  if (record(changed)) {
    for (const key of ['added', 'modified', 'removed']) {
      const values = changed[key];
      if (Array.isArray(values) && values.length) parts.push(values.length + ' ' + key);
    }
  }
  const list = Array.isArray(data) ? data : object.items ?? object.results;
  if (Array.isArray(list)) {
    const total = object.total;
    const known = typeof total === 'number' && Number.isSafeInteger(total) && total >= list.length;
    parts.push(known && total > list.length ? list.length + ' of ' + count(total, 'result') : count(list.length, 'result'));
  }
  if (images) parts.push(count(images, 'image'));
  if (!parts.length && typeof object.message === 'string' && !looksLikeJson(object.message.trimStart())) {
    parts.push(compact(object.message));
  }
  if (!parts.length && data === undefined && !looksStructured) parts.push(compact(text));
  return {
    label: compact(label),
    summary: compact(parts.join(' · ')),
    groupable: readOnly && Array.isArray(list) && !images && !alerts.length && !changed && !outcome && !object.message,
    ...(alerts.length && { warning: compact(alerts.join(' · ')) }),
  };
}
