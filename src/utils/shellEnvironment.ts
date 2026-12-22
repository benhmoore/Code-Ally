import path from 'node:path';
import { rgPath } from '@vscode/ripgrep';

/**
 * Whitelist of safe environment variables to pass to spawned processes.
 * This prevents leaking sensitive data (API keys, tokens) to subprocesses.
 */
const SAFE_ENV_VARS = [
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'NODE_ENV',
  'TZ',
  'PWD',
  'OLDPWD',
];

/** The environment every model-requested command starts from, with the bundled rg on the path. */
export function safeShellEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const key of SAFE_ENV_VARS) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  environment.PATH = [environment.PATH, path.dirname(rgPath)].filter(Boolean).join(path.delimiter);
  return environment;
}
