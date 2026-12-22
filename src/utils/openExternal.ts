import { spawn } from 'node:child_process';

function openCommand(target: string): [string, string[]] {
  switch (process.platform) {
    case 'darwin':
      return ['open', [target]];
    case 'win32':
      // cmd.exe would interpret `&` in a query string as a command separator.
      return /^https?:\/\//i.test(target)
        ? ['rundll32', ['url.dll,FileProtocolHandler', target]]
        : ['cmd', ['/c', 'start', '""', target]];
    default:
      return ['xdg-open', [target]];
  }
}

/** Open a file or URL in the system default application without waiting for it to exit. */
export function openExternal(target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const [command, args] = openCommand(target);
    const child = spawn(command, args, {
      detached: process.platform !== 'win32',
      stdio: 'ignore',
    });
    child.on('error', error => reject(new Error(`Failed to launch: ${error.message}`)));
    child.unref();
    // Give it a moment to fail on immediate errors.
    setTimeout(resolve, 100);
  });
}
