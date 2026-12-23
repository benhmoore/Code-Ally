import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  extractReferencedPaths,
  grantUserReferencedPaths,
  isUserReferencedPath,
  resetUserReferencedPaths,
} from '../UserReferencedPaths.js';
import { isPathWithinAllowedDirectories, setExtraAllowedRoots } from '../PathSecurity.js';
import { classifyAutoAction } from '../AutoActionPolicy.js';
import { ReadTool } from '../../tools/ReadTool.js';
import { WriteTool } from '../../tools/WriteTool.js';
import { ActivityStream } from '../../services/ActivityStream.js';

describe('UserReferencedPaths', () => {
  let outside: string;
  let shot: string;

  beforeEach(async () => {
    // Outside every allowed root: drop the test-suite grant of the temp dir.
    setExtraAllowedRoots([]);
    outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'user-ref-')));
    // Temporary files are readable by default; move that directory elsewhere.
    await mkdir(path.join(outside, 'tmp'));
    vi.stubEnv('TMPDIR', path.join(outside, 'tmp'));
    await mkdir(path.join(outside, 'Desk top'));
    shot = path.join(outside, 'Desk top', 'Screenshot 2026-12-20 at 4.59.04 PM.png');
    await writeFile(shot, 'png');
    await writeFile(path.join(outside, 'notes.txt'), 'hello outside');
  });

  afterEach(async () => {
    resetUserReferencedPaths();
    vi.unstubAllEnvs();
    setExtraAllowedRoots([os.tmpdir()]);
    await rm(outside, { recursive: true, force: true });
  });

  it('finds shell-escaped, quoted, unescaped, file:// and @ paths', () => {
    const escaped = shot.replace(/ /g, '\\ ');
    expect(extractReferencedPaths(`Has this been corrected? ${escaped}`).map(r => r.path)).toEqual([shot]);
    expect(extractReferencedPaths(`see "${shot}" please`).map(r => r.path)).toEqual([shot]);
    expect(extractReferencedPaths(`see ${shot}.`).map(r => r.path)).toEqual([shot]);
    expect(extractReferencedPaths(`open ${pathToFileURL(shot).href}`).map(r => r.path)).toEqual([shot]);
    expect(extractReferencedPaths(`@${path.join(outside, 'notes.txt')}`).map(r => r.path))
      .toEqual([path.join(outside, 'notes.txt')]);
    expect(extractReferencedPaths(`${outside}/missing.txt and /nope`)).toEqual([]);
  });

  it('matches macOS screenshot names with a narrow no-break space before PM', async () => {
    const mac = path.join(outside, 'Screenshot 2026-12-20 at 4.59.04\u202FPM.png');
    await writeFile(mac, 'png');
    const pasted = mac.replace(/ /g, '\\ '); // drag and drop escapes only ASCII spaces
    expect(extractReferencedPaths(`Has this been corrected? ${pasted}`).map(r => r.path)).toEqual([mac]);
    expect(extractReferencedPaths(`see ${mac.replace('\u202F', ' ')}`).map(r => r.path)).toEqual([mac]);
  });

  it('grants reads of a referenced file but not its siblings', async () => {
    const notes = path.join(outside, 'notes.txt');
    expect(await isPathWithinAllowedDirectories(notes, { access: 'read' })).toBe(false);

    grantUserReferencedPaths(`look at ${notes}`);
    expect(await isPathWithinAllowedDirectories(notes, { access: 'read' })).toBe(true);
    expect(await isPathWithinAllowedDirectories(shot, { access: 'read' })).toBe(false);
    expect(await isPathWithinAllowedDirectories(notes)).toBe(false);
  });

  it('grants the contents of a referenced directory', () => {
    grantUserReferencedPaths(`what's in ${outside}`);
    expect(isUserReferencedPath(shot)).toBe(true);
    expect(isUserReferencedPath(path.dirname(outside))).toBe(false);
  });

  it('never grants the home directory or filesystem root', () => {
    expect(grantUserReferencedPaths(`${os.homedir()} and /`)).toEqual([]);
  });

  it('lets the read tool open a referenced file while writes stay denied', async () => {
    const notes = path.join(outside, 'notes.txt');
    const read = new ReadTool(new ActivityStream());
    const write = new WriteTool(new ActivityStream());

    expect((await read.execute({ file_path: notes })).success).toBe(false);

    grantUserReferencedPaths(notes);
    const result = await read.execute({ file_path: notes });
    expect(result.success).toBe(true);
    expect(JSON.stringify(result)).toContain('hello outside');

    const written = await write.execute({ file_path: notes, content: 'overwritten' });
    expect(written.success).toBe(false);
    expect(written.error_type).toBe('security_error');
  });

  it('auto mode allows reading a referenced file without asking', async () => {
    const notes = path.join(outside, 'notes.txt');
    const input = { toolName: 'read', args: { file_path: notes }, workspaceRoot: process.cwd() };
    expect((await classifyAutoAction(input)).kind).toBe('ask');
    grantUserReferencedPaths(notes);
    expect((await classifyAutoAction(input)).kind).toBe('allow');
  });
});
