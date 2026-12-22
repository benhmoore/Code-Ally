import { describe, expect, it, vi } from 'vitest';
import { clipboardCommands, copyToClipboard } from '../clipboard.js';

const names = (env: NodeJS.ProcessEnv, platform: string) => clipboardCommands(env, platform).map(({ command }) => command);

describe('clipboard', () => {
  it('chooses programs for the desktop in use, and none over SSH', () => {
    expect(names({}, 'darwin')).toEqual(['pbcopy']);
    expect(names({}, 'win32')).toEqual(['powershell.exe']);
    expect(names({ WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }, 'linux')).toEqual(['wl-copy', 'xclip', 'xsel']);
    expect(names({ WSL_DISTRO_NAME: 'Ubuntu' }, 'linux')).toEqual(['powershell.exe']);
    expect(names({}, 'linux')).toEqual([]);
    expect(names({ SSH_CONNECTION: '1' }, 'darwin')).toEqual([]);
  });

  it('tries each program, then asks the terminal', async () => {
    const write = vi.fn();
    const run = vi.fn(async ({ command }: { command: string }) => command === 'xclip');
    const env = { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' };
    expect(await copyToClipboard('héllo', { env, platform: 'linux', write, run })).toBe('copied');
    expect(run).toHaveBeenCalledTimes(2);
    expect(write).not.toHaveBeenCalled();

    run.mockResolvedValue(false);
    expect(await copyToClipboard('héllo', { env, platform: 'linux', write, run })).toBe('sent');
    expect(write).toHaveBeenCalledWith(`\x1b]52;c;${Buffer.from('héllo').toString('base64')}\x07`);
  });
});
