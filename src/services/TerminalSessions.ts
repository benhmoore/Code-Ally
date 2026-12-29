/**
 * Runs full-screen and interactive programs in a real pseudo-terminal, and keeps
 * what their screen shows as text.
 *
 * Output goes through a terminal emulator rather than being stripped of escape
 * codes, so the text is what a person would see, not a log of redraws.
 */
import { access, chmod, constants } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import xterm, { type Terminal } from '@xterm/headless';
import type { IPty } from 'node-pty';
import type { StatusReminder } from '../types/index.js';
import { formatDuration } from '../utils/time.js';
import { safeShellEnvironment } from '../utils/shellEnvironment.js';
import { encodeKey } from './terminalKeys.js';
import { logger } from './Logger.js';

const MAX_RUNNING = 4;
const MAX_RETAINED = 8;
const SCROLLBACK_LINES = 2000;
const MAX_FRAMES = 500;
/** A forgotten program must not run forever. */
const IDLE_LIMIT_MS = 30 * 60 * 1000;
const KILL_GRACE_MS = 2000;
/** No output for this long means the program has finished drawing. */
const QUIET_MS = 250;

export interface TerminalFrame {
  /** Milliseconds since recording began. */
  at: number;
  text: string;
}

export interface TerminalScreen {
  text: string;
  cursor: { row: number; column: number; visible: boolean };
  /** Lines that scrolled off the top. Full-screen programs have none. */
  history: string[];
}

export interface TerminalWait {
  timeoutMs: number;
  /** Return as soon as the screen shows this. */
  text?: string;
  signal?: AbortSignal;
}

interface Session {
  id: string;
  command: string;
  ownerId?: string;
  startTime: number;
  pty: IPty;
  terminal: Terminal;
  exit?: { code: number; signal?: number };
  lastOutput: number;
  /** Until a program first draws, silence means it is still starting. */
  hasOutput: boolean;
  cursorVisible: boolean;
  frames?: { start: number; list: TerminalFrame[]; dropped: number };
  idle: NodeJS.Timeout;
  changed: Set<() => void>;
  closed: Promise<void>;
}

export class TerminalSessions {
  private readonly sessions = new Map<string, Session>();
  private closing = false;

  async start(options: { command: string; directory: string; columns: number; rows: number; ownerId?: string }): Promise<string> {
    if (this.closing) throw new Error('Ally is shutting down.');
    const running = [...this.sessions.values()].filter(session => !session.exit);
    if (running.length >= MAX_RUNNING)
      throw new Error(`${MAX_RUNNING} terminals are already running (${running.map(session => session.id).join(', ')}). Stop one first.`);
    const { spawn } = await loadPty();
    const pty = spawn('bash', ['--noprofile', '--norc', '-c', options.command], {
      name: 'xterm-256color',
      cols: options.columns,
      rows: options.rows,
      cwd: options.directory,
      env: { ...safeShellEnvironment(), TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    });
    const terminal = new xterm.Terminal({
      cols: options.columns, rows: options.rows, scrollback: SCROLLBACK_LINES, allowProposedApi: true,
    });
    const id = `terminal-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    let closed!: () => void;
    const session: Session = {
      id, command: options.command, ownerId: options.ownerId, startTime: Date.now(), pty, terminal,
      lastOutput: Date.now(), hasOutput: false, cursorVisible: true,
      idle: this.idleTimer(id), changed: new Set(), closed: new Promise(resolve => { closed = resolve; }),
    };
    for (const [final, visible] of [['h', true], ['l', false]] as const) {
      terminal.parser.registerCsiHandler({ prefix: '?', final }, modes => {
        if (modes.includes(25)) session.cursorVisible = visible;
        return false; // Only observed: the terminal still handles it.
      });
    }
    pty.onData(data => {
      session.lastOutput = Date.now();
      session.hasOutput = true;
      terminal.write(data, () => {
        recordFrame(session);
        for (const notify of session.changed) notify();
      });
    });
    // Programs ask the terminal about itself, such as where the cursor is, and wait for the answer.
    terminal.onData(data => { if (!session.exit) pty.write(data); });
    pty.onExit(({ exitCode, signal }) => {
      clearTimeout(session.idle);
      session.exit = { code: exitCode, ...(signal ? { signal } : {}) };
      // An empty write runs its callback after everything still being drawn.
      terminal.write('', () => {
        recordFrame(session);
        for (const notify of session.changed) notify();
        closed();
      });
    });
    this.sessions.set(id, session);
    this.forgetOldest();
    return id;
  }

  /** Type text, then press the keys. */
  send(id: string, text: string | undefined, keys: readonly string[]): void {
    const session = this.get(id);
    if (session.exit) throw new Error(`The program in ${id} has exited.`);
    // Encode everything first, so an unknown key sends nothing.
    const encoded = keys.map(key => encodeKey(key, session.terminal.modes.applicationCursorKeysMode)).join('');
    session.pty.write((text ?? '').replace(/\r?\n/g, '\r') + encoded);
    session.lastOutput = Date.now();
  }

  resize(id: string, columns: number, rows: number): void {
    const session = this.get(id);
    if (session.exit) throw new Error(`The program in ${id} has exited.`);
    session.terminal.resize(columns, rows);
    session.pty.resize(columns, rows);
    session.lastOutput = Date.now();
  }

  startRecording(id: string): void {
    const session = this.get(id);
    session.frames = { start: Date.now(), list: [], dropped: 0 };
    recordFrame(session);
  }

  /** Every distinct screen drawn since recording began, including ones later drawn over. */
  stopRecording(id: string): { frames: TerminalFrame[]; dropped: number } {
    const session = this.get(id);
    const { list = [], dropped = 0 } = session.frames ?? {};
    session.frames = undefined;
    return { frames: list, dropped };
  }

  /** Wait for the expected text, for drawing to settle, or for the program to exit. */
  async settle(id: string, wait: TerminalWait): Promise<'ready' | 'exited' | 'timeout'> {
    const session = this.get(id);
    const deadline = Date.now() + wait.timeoutMs;
    for (;;) {
      wait.signal?.throwIfAborted();
      if (wait.text !== undefined && screenText(session.terminal).includes(wait.text)) return 'ready';
      if (session.exit) {
        await session.closed;
        return wait.text !== undefined && screenText(session.terminal).includes(wait.text) ? 'ready' : 'exited';
      }
      const now = Date.now();
      const quietFor = session.hasOutput ? now - session.lastOutput : 0;
      if (wait.text === undefined && quietFor >= QUIET_MS) return 'ready';
      if (now >= deadline) return 'timeout';
      await change(session, Math.min(deadline - now, wait.text === undefined ? QUIET_MS - quietFor : Infinity), wait.signal);
    }
  }

  screen(id: string): TerminalScreen {
    const { terminal, cursorVisible } = this.get(id);
    const buffer = terminal.buffer.active;
    return {
      text: screenText(terminal),
      cursor: { row: buffer.cursorY + 1, column: buffer.cursorX + 1, visible: cursorVisible },
      history: readLines(terminal, 0, buffer.baseY),
    };
  }

  describe(id: string): { command: string; columns: number; rows: number; exit?: { code: number; signal?: number } } {
    const { command, terminal, exit } = this.get(id);
    return { command, columns: terminal.cols, rows: terminal.rows, exit };
  }

  /** The command, or undefined when the terminal is unknown. */
  commandOf(id: string): string | undefined {
    return this.sessions.get(id)?.command;
  }

  /** The commands that have not exited. */
  running(): string[] {
    return [...this.sessions.values()].filter(session => !session.exit).map(session => session.command);
  }

  /** What a terminal is running and showing, without counting as use of it. */
  inspect(id: string): { command: string; ownerId?: string; running: boolean; screen: string } | undefined {
    const session = this.sessions.get(id);
    return session && {
      command: session.command, ownerId: session.ownerId, running: !session.exit, screen: screenText(session.terminal),
    };
  }

  async stop(id: string): Promise<void> {
    const session = this.get(id);
    if (session.exit) return;
    signalGroup(session, 'SIGHUP');
    const escalate = setTimeout(() => signalGroup(session, 'SIGKILL'), KILL_GRACE_MS);
    try { await session.closed; }
    finally { clearTimeout(escalate); }
  }

  getStatusReminders(ownerId?: string): StatusReminder[] {
    return [...this.sessions.values()]
      .filter(session => !session.exit && (ownerId === undefined || session.ownerId === ownerId))
      .map(session => ({
        state: `${session.id} running`,
        text: `Terminal ${session.id} [running]: "${session.command}" (${formatDuration(Date.now() - session.startTime)}). `
          + 'Stop it with the terminal tool when you no longer need it.',
      }));
  }

  /** Called when Ally exits. */
  async cleanup(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.sessions.keys()].map(id => this.stop(id)));
    for (const { terminal } of this.sessions.values()) terminal.dispose();
    this.sessions.clear();
  }

  private get(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`No terminal ${id}. Start one first.`);
    if (!session.exit) {
      clearTimeout(session.idle);
      session.idle = this.idleTimer(id);
    }
    return session;
  }

  private idleTimer(id: string): NodeJS.Timeout {
    return setTimeout(() => {
      logger.info(`[TERMINAL] Stopping ${id} after ${formatDuration(IDLE_LIMIT_MS)} without use`);
      void this.stop(id);
    }, IDLE_LIMIT_MS).unref();
  }

  /** Exited programs keep their last screen for a while. */
  private forgetOldest(): void {
    for (const [id, session] of this.sessions) {
      if (this.sessions.size <= MAX_RETAINED) return;
      if (!session.exit) continue;
      session.terminal.dispose();
      this.sessions.delete(id);
    }
  }
}

function change(session: Session, limitMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      session.changed.delete(done);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(1, limitMs));
    session.changed.add(done);
    signal?.addEventListener('abort', done, { once: true });
  });
}

function recordFrame(session: Session): void {
  const { frames } = session;
  if (!frames) return;
  const text = screenText(session.terminal);
  if (frames.list.at(-1)?.text === text) return;
  if (frames.list.length >= MAX_FRAMES) frames.dropped++;
  else frames.list.push({ at: Date.now() - frames.start, text });
}

function readLines(terminal: Terminal, start: number, end: number): string[] {
  const buffer = terminal.buffer.active;
  return Array.from({ length: end - start }, (_, index) => buffer.getLine(start + index)?.translateToString(true) ?? '');
}

function screenText(terminal: Terminal): string {
  const { baseY } = terminal.buffer.active;
  return readLines(terminal, baseY, baseY + terminal.rows).join('\n').replace(/\s+$/, '');
}

/** The program leads its own process group, so this also reaches what it started. */
function signalGroup(session: Session, signal: NodeJS.Signals): void {
  try {
    if (process.platform === 'win32') session.pty.kill();
    else process.kill(-session.pty.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') logger.warn(`[TERMINAL] Could not signal ${session.id}:`, error);
  }
}

let loading: Promise<typeof import('node-pty')> | undefined;

/** An optional native module: Ally must still start where it could not be installed. */
function loadPty(): Promise<typeof import('node-pty')> {
  loading ??= (async () => {
    await restoreHelperPermission();
    const module = await import('node-pty') as typeof import('node-pty') & { default?: typeof import('node-pty') };
    return module.default ?? module;
  })().catch(error => {
    loading = undefined;
    throw new Error('Terminals are unavailable because the optional node-pty package did not install. Allow its install script, then reinstall Ally\'s packages.', { cause: error });
  });
  return loading;
}

/** node-pty 1.1 ships this macOS helper without its execute permission, and npm can block the script that restores it. */
async function restoreHelperPermission(): Promise<void> {
  if (process.platform !== 'darwin') return;
  const root = path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json'));
  const helper = path.join(root, 'prebuilds', `darwin-${process.arch}`, 'spawn-helper');
  try {
    await access(helper, constants.F_OK);
  } catch {
    return; // Built from source, which sets the permission.
  }
  await access(helper, constants.X_OK).catch(() => chmod(helper, 0o755));
}
