import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommandContext, CommandSpec } from '@agent/commands/spec.js';
import { loadPluginCommands, markdownCommand } from '../MarkdownCommandLoader.js';

const run = (command: CommandSpec, typed?: string) => command.actions[0]!.run({ arguments: typed }, {} as CommandContext);

describe('a markdown command', () => {
  it('has its name from the file and the rest from the frontmatter', () => {
    const command = markdownCommand('Search', 'wiki', '---\ndescription: Search the wiki\nallowed-tools:\n  - "mcp-wiki-*"\n  - Read\n---\n\nSearch for $ARGUMENTS\n');
    expect(command).toMatchObject({ name: 'search', description: 'Search the wiki', category: 'Plugins', scope: 'primary-conversation' });
    expect(run(command, 'cats')).toEqual({ kind: 'submit', prompt: 'Search for cats', allowedTools: ['mcp-wiki-*', 'Read'] });
  });

  it('takes the tools on one line too, with a comma inside a rule', () => {
    const command = markdownCommand('x', 'p', '---\nallowed-tools: Read, Bash(git log:*, git diff:*)\n---\nGo');
    expect(run(command)).toMatchObject({ allowedTools: ['Read', 'Bash(git log:*, git diff:*)'] });
  });

  it('works without frontmatter and allows nothing then', () => {
    const command = markdownCommand('plain', 'p', 'Just text. $ARGUMENTS');
    expect(command.description).toBe('Command of the plugin p');
    expect(run(command)).toEqual({ kind: 'submit', prompt: 'Just text. ', allowedTools: [] });
  });

  it('puts what was typed in every place, as it was typed', () => {
    const command = markdownCommand('twice', 'p', '$ARGUMENTS and $ARGUMENTS');
    expect(run(command, `$& "a  b"`)).toMatchObject({ prompt: `$& "a  b" and $& "a  b"` });
  });
});

describe('the commands of a plugin', () => {
  let plugin: string;
  beforeEach(async () => { plugin = await mkdtemp(join(tmpdir(), 'ally-plugin-commands-')); });
  afterEach(() => rm(plugin, { recursive: true, force: true }));

  it('are the markdown files in its folder', async () => {
    await mkdir(join(plugin, 'commands', 'folder.md'), { recursive: true });
    for (const file of ['b.md', 'a.md', 'README.txt', 'two words.md']) await writeFile(join(plugin, 'commands', file), 'Text');
    expect((await loadPluginCommands(plugin, 'p')).map(({ name }) => name)).toEqual(['a', 'b']);
  });

  it('are none without the folder', async () => {
    expect(await loadPluginCommands(plugin, 'p')).toEqual([]);
  });
});
