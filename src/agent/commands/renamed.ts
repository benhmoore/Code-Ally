/** Where the commands of version 0.3 went. It says so for one release: drop this file after that. */
const RENAMED: Readonly<Record<string, string>> = {
  'add-dir': 'dirs add',
  'defocus': 'focus clear',
  'init': 'config setup',
  'list-dirs': 'dirs',
  'remove-dir': 'dirs remove',
  'task': 'processes',
  'task kill': 'processes stop',
  'marketplace uninstall': 'marketplace remove',
  'mcp status': 'mcp list',
  'memory delete': 'memory remove',
  'memory forget': 'memory remove',
  'model ally': 'model primary',
  'model main': 'model primary',
  'model service': 'model background',
  'project clear': 'project remove',
  'prompt delete': 'prompt remove',
  'schedule delete': 'schedule remove',
  'schedule delete-all': 'schedule clear',
  'schedule remove-all': 'schedule clear',
};

/** Where a command or an action of one went. Of a command that is still there, only the action can have. */
export function movedTo(command: string, action: string, exists: boolean): string | undefined {
  if (!exists && command === 'history') return '/history was removed. Scroll the conversation to read it.';
  const name = [`${command} ${action.toLowerCase()}`, ...(exists ? [] : [command])].find(key => Object.hasOwn(RENAMED, key));
  return name && `/${name} was renamed to /${RENAMED[name]}`;
}
