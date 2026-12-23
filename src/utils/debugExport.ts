import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXPORTS_DIR } from '../config/paths.js';
import { redactSensitiveText } from './redaction.js';

/**
 * Save something for looking into a problem, and return where it is. Every such
 * file is in one folder, without keys and tokens, and for this user only.
 */
export function writeDebugExport(name: string, content: string | object): string {
  const isText = typeof content === 'string';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = join(EXPORTS_DIR, `${name}-${stamp}.${isText ? 'txt' : 'json'}`);
  mkdirSync(EXPORTS_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(file, `${redactSensitiveText(isText ? content : JSON.stringify(content, null, 2)).trimEnd()}\n`, { mode: 0o600 });
  return file;
}
