/** Writes text to the system clipboard, or asks the terminal to when there is no local one. */

import { spawn } from 'node:child_process';

export type ClipboardResult = 'copied' | 'sent';

interface ClipboardCommand {
  command: string;
  args: string[];
}

export interface ClipboardOptions {
  env?: NodeJS.ProcessEnv;
  platform?: string;
  /** Raw terminal writer for the OSC 52 fallback. */
  write?: (sequence: string) => void;
  run?: (command: ClipboardCommand, text: string) => Promise<boolean>;
}

const COMMAND_TIMEOUT_MS = 2000;

/** Clipboard programs worth trying, best first. Over SSH they would fill the wrong machine's clipboard. */
export function clipboardCommands(env: NodeJS.ProcessEnv, platform: string): ClipboardCommand[] {
  if (env.SSH_CONNECTION || env.SSH_TTY) return [];
  const windows = {
    command: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::InputEncoding = [Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())'],
  };
  if (platform === 'darwin') return [{ command: 'pbcopy', args: [] }];
  if (platform === 'win32') return [windows];
  const commands: ClipboardCommand[] = [];
  if (env.WAYLAND_DISPLAY) commands.push({ command: 'wl-copy', args: [] });
  if (env.DISPLAY) {
    commands.push({ command: 'xclip', args: ['-selection', 'clipboard'] }, { command: 'xsel', args: ['--clipboard', '--input'] });
  }
  if (env.WSL_DISTRO_NAME) commands.push(windows);
  return commands;
}

function runCommand({ command, args }: ClipboardCommand, text: string): Promise<boolean> {
  return new Promise(resolve => {
    // pbcopy decodes its input with the locale, which may be unset.
    const child = spawn(command, args, {
      stdio: ['pipe', 'ignore', 'ignore'], env: { ...process.env, LC_ALL: 'en_US.UTF-8' }, windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill();
      resolve(false);
    }, COMMAND_TIMEOUT_MS);
    const settle = (copied: boolean) => {
      clearTimeout(timer);
      resolve(copied);
    };
    child.on('error', () => settle(false));
    // xclip and wl-copy leave a process behind to serve the clipboard, so wait for exit and not for close.
    child.on('exit', code => settle(code === 0));
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}

const writeToTerminal = (sequence: string): void => {
  if (process.stdout.isTTY) process.stdout.write(sequence);
};

/** `sent` means the terminal was asked to copy; it gives no answer, and some terminals refuse. */
export async function copyToClipboard(text: string, options: ClipboardOptions = {}): Promise<ClipboardResult> {
  const { env = process.env, platform = process.platform, write = writeToTerminal, run = runCommand } = options;
  for (const command of clipboardCommands(env, platform)) {
    if (await run(command, text)) return 'copied';
  }
  write(`\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`);
  return 'sent';
}
