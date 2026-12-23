/** The conversation in the terminal. */
import { render } from 'ink';
import React from 'react';
import { logger } from '../services/Logger.js';
import { TerminalImages } from '../services/TerminalImages.js';
import { App } from '../ui/App.js';
import { atomicWriteFile } from '../utils/atomicFile.js';
import { BACKGROUND_COLOR_REQUEST, setTerminalTitle } from '../utils/terminal.js';
import { detectImageSupport } from '../utils/terminalGraphics.js';
import { TerminalInputStream } from '../utils/terminalInput.js';
import type { Application } from './bootstrap.js';
import { endProcess } from './exit.js';
import { claimScreen, writeTerminal } from './terminal.js';

export interface Appearance {
  /** The color of the profile. */
  accent: string;
  color: boolean;
  /** Open setup first. */
  setup: boolean;
}

export async function runInteractive(application: Application, { accent, color, setup }: Appearance): Promise<void> {
  const { config, activityStream, agent, options, resumed, notices, plugins, mcpServers } = application;
  setTerminalTitle('New Session');

  // Terminal reports (mouse, cursor position) are split off before Ink
  // parses keys; the app resolves clicks from the same stream.
  const input = new TerminalInputStream(process.stdin);
  // Ink queries keyboard support before its input hooks mount and enable raw
  // mode. Until then the terminal would echo its own reply onto the screen.
  if (input.isTTY) input.setRawMode(true);

  const images = new TerminalImages(writeTerminal);
  let unmount = () => {};
  claimScreen(() => { unmount(); images.dispose(); });
  askTerminal(input, images, color);

  const { readyFile } = options;
  const app = render(
    React.createElement(App, {
      config,
      activityStream,
      agent,
      terminalInput: input,
      terminalImages: images,
      accent,
      color,
      resumeSession: resumed,
      showSetupWizard: setup,
      validateProviderOnStartup: !setup,
      activePluginCount: plugins.active,
      totalPluginCount: plugins.total,
      activeMcpCount: mcpServers.active,
      totalMcpCount: mcpServers.total,
      startupNotices: notices,
      onInteractiveReady: readyFile === undefined ? undefined : () => {
        atomicWriteFile(readyFile, `${process.pid}\n`).catch((error: unknown) => {
          logger.error(`[CLI] Could not write the ready file ${readyFile}:`, error);
        });
      },
    }),
    {
      // Ink types stdin as a TTY ReadStream but only relies on the members
      // TerminalInputStream forwards (isTTY, setRawMode, ref, unref, read).
      stdin: input as unknown as NodeJS.ReadStream,
      // Ctrl+C belongs to useInterruptKey.
      exitOnCtrlC: false,
      // Without this protocol terminals send the same byte for Enter and
      // Shift+Enter. Ink enables it only if the terminal reports support.
      kittyKeyboard: { mode: 'auto' },
      patchConsole: true,
      // Keep shell history untouched. The transcript owns paging and search.
      alternateScreen: true,
      // Rewrite only the lines that changed between frames. The default
      // writer erases and repaints the whole live region on every frame,
      // which is the flicker seen while a response streams.
      incrementalRendering: true,
    },
  );
  unmount = app.unmount;

  await app.waitUntilExit();
  await endProcess();
}

/** The answers arrive once the conversation is up. Until then, and from terminals that cannot, images are text and the theme is a guess. */
function askTerminal(input: TerminalInputStream, images: TerminalImages, color: boolean): void {
  if (!input.isTTY || !process.stdout.isTTY) return;
  // The Linux console would print the question.
  if (color && process.env.TERM !== 'linux') writeTerminal(BACKGROUND_COLOR_REQUEST);
  void detectImageSupport(input, writeTerminal).then(supported => { if (supported) images.enable(); });
}
