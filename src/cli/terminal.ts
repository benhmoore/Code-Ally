/** The terminal as Ally borrows it, and how it is given back. */
import { createInterface } from 'node:readline/promises';
import { MOUSE_TRACKING_DISABLE, TEXT_STYLE_RESET } from '../utils/terminal.js';

let outputAvailable = true;
/** Takes down what is on the screen. Set while the conversation is. */
let takeDown: (() => void) | undefined;

export const hasTerminal = (): boolean => process.stdin.isTTY === true && process.stdout.isTTY === true;

function isClosedTerminalError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPIPE' || code === 'EIO' || code === 'ERR_STREAM_DESTROYED';
}

function loseOutput(error: unknown): void {
  outputAvailable = false;
  if (!isClosedTerminalError(error)) process.exitCode = 1;
}

/**
 * A terminal, SSH or tmux session can close before its signal has been dealt
 * with. The streams then emit errors rather than throw. Without a listener they
 * are fatal, and are reported to the stream that is gone.
 */
export function guardOutput(): void {
  for (const stream of [process.stdout, process.stderr]) stream.on('error', loseOutput);
}

export const canWrite = (): boolean => outputAvailable && !process.stdout.destroyed && process.stdout.writable;

export function writeTerminal(text: string): void {
  if (!canWrite()) return;
  try {
    process.stdout.write(text);
  } catch (error) {
    loseOutput(error);
  }
}

export function claimScreen(release: () => void): void {
  takeDown = release;
}

export const isScreenClaimed = (): boolean => takeDown !== undefined;

/** Undo every mode the conversation can have set. Once, because leaving the alternate screen twice moves the cursor over what was printed since. */
export function releaseScreen(): void {
  if (!takeDown) return;
  const release = takeDown;
  takeDown = undefined;
  release();
  writeTerminal(
    '\x1b]8;;\x1b\\' // Close an open hyperlink
    + '\x1b]9;4;0;\x07' // Clear the progress bar of the tab
    + TEXT_STYLE_RESET
    + '\x1b[?25h' // Show the cursor
    + '\x1b[<u' // Pop the kitty keyboard mode, which is kept per screen, so before leaving this one
    + '\x1b[?1049l' // Leave the alternate screen
    + '\x1b[?2004l' // Pastes are no longer bracketed
    + MOUSE_TRACKING_DISABLE
    + '\n'
  );
}

/** After Ctrl+Z and `fg`. What is on the screen stays. */
export function reassertScreen(): void {
  if (!takeDown || !process.stdout.isTTY) return;
  writeTerminal(
    TEXT_STYLE_RESET
    + '\x1b[?25h'
    + '\x1b]8;;\x1b\\'
    + '\x1b[?2004h' // Pastes and dropped files are bracketed
    + MOUSE_TRACKING_DISABLE
  );
}

/** Ask before Ally has its screen. Anything but yes is no, and so is closing the input. */
export async function confirm(question: string): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const closed = new Promise<undefined>(resolve => prompt.once('close', () => resolve(undefined)));
  try {
    const answer = await Promise.race([prompt.question(`${question} (y/N) `), closed]);
    if (answer === undefined) {
      // Nobody pressed Enter, so what is printed next would follow the question.
      writeTerminal('\n');
      return false;
    }
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    prompt.close();
  }
}
