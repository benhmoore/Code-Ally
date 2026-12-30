import { expect, it } from 'vitest';
import { ActivityStream } from '../../services/ActivityStream.js';
import { GlobTool } from '../GlobTool.js';
import { GrepTool } from '../GrepTool.js';

const stream = new ActivityStream();
const grep = new GrepTool(stream);
const glob = new GlobTool(stream);

it.each([
  [grep, { pattern: 'unused', file_path: 'one.ts' }],
  [glob, { patterns: ['one.ts'], directory: 'src' }],
  [grep, { pattern: 'unused', path: 'src', include: '*.ts' }],
] as const)('rejects unrecognized search constraints before defaulting to the whole project', async (tool, args) => {
  expect(tool.validateArgs(args)).toMatchObject({ valid: false, error_type: 'validation_error' });
  expect(await tool.execute(args)).toMatchObject({ success: false, error_type: 'validation_error' });
});

it('allows omitted roots and supported search flags', () => {
  expect(grep.validateArgs({ pattern: 'value', '-A': 2, '-i': true })).toBeNull();
  expect(glob.validateArgs({ patterns: ['*.ts'] })).toBeNull();
});
