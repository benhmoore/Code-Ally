/**
 * Slash commands of a plugin. Each `commands/<name>.md` is one: its text is the
 * prompt, with `$ARGUMENTS` where the arguments go.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import type { CommandSpec } from '@agent/commands/spec.js';
import { action } from '@agent/commands/spec.js';
import { logger } from '../services/Logger.js';
import { formatError } from '../utils/errorUtils.js';
import { parseFrontmatterYAML, extractFrontmatter } from '../utils/yamlUtils.js';

const ARGUMENTS = 'arguments';

/** A list, or names with commas between them. A comma inside parentheses belongs to the name. */
function toolList(value: unknown): string[] {
  const names = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/,(?![^(]*\))/) : [];
  return names.flatMap(name => typeof name === 'string' && name.trim() ? [name.trim()] : []);
}

export function markdownCommand(name: string, pluginName: string, content: string): CommandSpec {
  const parsed = extractFrontmatter(content);
  const { description, 'allowed-tools': tools } = parsed ? parseFrontmatterYAML(parsed.frontmatter) : {} as Record<string, unknown>;
  const template = (parsed?.body ?? content).trim();
  const allowedTools = toolList(tools);
  return {
    name: name.toLowerCase(),
    description: typeof description === 'string' && description ? description : `Command of the plugin ${pluginName}`,
    category: 'Plugins',
    scope: 'primary-conversation',
    actions: [action({
      args: [{ name: ARGUMENTS, optional: true, rest: true }],
      // A function, as `$&` in what was typed is text and not a pattern.
      run: ({ arguments: typed = '' }) => ({ kind: 'submit', prompt: template.replace(/\$ARGUMENTS/g, () => typed), allowedTools }),
    })],
  };
}

/** The commands in the folder of a plugin. A file that cannot be read is left out. */
export async function loadPluginCommands(installPath: string, pluginName: string): Promise<CommandSpec[]> {
  const folder = join(installPath, 'commands');
  // Most plugins have none.
  const files = await readdir(folder).catch(() => []);
  const commands = await Promise.all(files.filter(file => file.endsWith('.md')).sort().map(async file => {
    const name = basename(file, '.md');
    if (/[\s/\p{Cc}]/u.test(name)) {
      logger.warn(`[PLUGINS] "${file}" of ${pluginName} cannot be the name of a command`);
      return undefined;
    }
    try {
      return markdownCommand(name, pluginName, await readFile(join(folder, file), 'utf-8'));
    } catch (error) {
      logger.warn(`[PLUGINS] Could not read the command "${file}" of ${pluginName}: ${formatError(error)}`);
      return undefined;
    }
  }));
  return commands.filter(command => command !== undefined);
}
