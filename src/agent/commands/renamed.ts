/** What became of the commands of version 0.3. It says so for one release: drop this file after that. */
const RENAMED: Readonly<Record<string, string>> = {
  'add-dir': 'dirs add',
  'init': 'config setup',
  'list-dirs': 'dirs',
  'remove-dir': 'dirs remove',
  'task': 'processes',
  'task kill': 'processes stop',
  'mcp status': 'mcp list',
  'memory delete': 'memory remove',
  'memory forget': 'memory remove',
  'model ally': 'model primary',
  'model main': 'model primary',
  'model service': 'model background',
  'project clear': 'project remove',
};
const REMOVED: Readonly<Record<string, string>> = {
  defocus: 'It lifted the limit that /focus set.',
  focus: 'Say in your message which folder to work in.',
  history: 'Scroll the conversation to read it.',
  marketplace: 'Skills, hooks and MCP servers of your own still work without a plugin.',
  prompt: 'The prompts you saved are still in the data folder.',
  schedule: 'Use the scheduler of your system with ally --once.',
};

/** Where a command or an action of one went. Of a command that is still there, only the action can have. */
export function movedTo(command: string, action: string, exists: boolean): string | undefined {
  if (!exists && Object.hasOwn(REMOVED, command)) return `/${command} was removed. ${REMOVED[command]}`;
  const name = [`${command} ${action.toLowerCase()}`, ...(exists ? [] : [command])].find(key => Object.hasOwn(RENAMED, key));
  return name && `/${name} was renamed to /${RENAMED[name]}`;
}
