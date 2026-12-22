/** Reads the edit records that every Ally session keeps for undo, across this project's sessions. */
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { getProjectSessionsDir } from '../config/paths.js';
import type { PatchMetadata } from './PatchManager.js';

export type RecordedEditor = 'this-session' | 'other-session';

/**
 * Which session last recorded an edit to each file after the given time.
 * Files without such a record are left out.
 */
export async function findRecordedEditors(
  files: ReadonlyMap<string, number>,
  currentSession: string | null,
  sessionsDir = getProjectSessionsDir()
): Promise<Map<string, RecordedEditor>> {
  const latest = new Map<string, { time: number; editor: RecordedEditor }>();
  const earliest = Math.min(...files.values());
  const sessions = await readdir(sessionsDir).catch(() => []);
  await Promise.all(sessions.map(async session => {
    const index = path.join(sessionsDir, session, 'patches', 'patch_index.json');
    try {
      // Most sessions are old; do not parse records that cannot matter.
      if ((await stat(index)).mtimeMs < earliest) return;
      const { patches } = JSON.parse(await readFile(index, 'utf8')) as { patches: PatchMetadata[] };
      for (const patch of patches) {
        const since = files.get(patch.file_path);
        const time = Date.parse(patch.timestamp);
        if (since === undefined || !(time > since) || time <= (latest.get(patch.file_path)?.time ?? 0)) continue;
        latest.set(patch.file_path, { time, editor: session === currentSession ? 'this-session' : 'other-session' });
      }
    } catch {
      // No records, or being replaced right now: the change is reported without a name.
    }
  }));
  return new Map([...latest].map(([file, { editor }]) => [file, editor]));
}
