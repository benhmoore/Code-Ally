import React from 'react';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stripAnsi, visibleLength } from '@utils/terminalText.js';
import { renderToString } from '../../components/__tests__/helpers/keys.js';
import { deriveWidths, TerminalContext } from '../../contexts/TerminalContext.js';
import { StartScreen, type StartScreenProps } from '../StartScreen.js';

const drawn = (props: Partial<StartScreenProps>, columns = 80, rows = 30) => stripAnsi(renderToString(
  <TerminalContext.Provider value={deriveWidths(columns, rows)}><StartScreen width={columns} {...props}/></TerminalContext.Provider>, { columns },
)).split('\n').map(line => line.trimEnd());

describe('StartScreen', () => {
  const home = process.cwd();
  let directory: string;
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'ally-start-')));
    process.chdir(directory);
  });
  afterEach(async () => {
    process.chdir(home);
    await rm(directory, { recursive: true, force: true });
  });

  it('names the project, the model and the connection, then three commands', () => {
    const rows = drawn({ config: { model: 'llama', provider: 'ollama' }, connectionState: 'connected', mcpServers: { active: 1, total: 2 }, notices: ['Welcome back'] });
    expect(rows).toEqual(expect.arrayContaining([
      ` ${basename(directory)}`, ' llama · ollama · connected', ' 1/2 MCP servers',
      ' /resume open a session    /model switch models    /help all commands', ' Welcome back',
    ]));
  });

  it.each([['checking', 'connecting…'], ['unreachable', 'cannot connect']] as const)('says when the connection is %s', (connectionState, text) => {
    const lines = drawn({ config: { model: 'llama' }, connectionState });
    if (connectionState === 'checking') expect(lines).toContainEqual(expect.stringMatching(/^ \S+ llama · connecting…$/u));
    else expect(lines).toContain(` llama · ${text}`);
  });

  it('says that no model is set and how to choose one', () => {
    const text = drawn({ config: { model: null }, connectionState: 'connected' }).join('\n');
    expect(text).toContain('No model is set, so Ally cannot answer');
    expect(text).toContain('/config setup choose a model');
    expect(text).not.toMatch(/connected|\/model/);
  });

  it.each([[44, 16], [40, 12]])('fits %i columns and %i rows', (columns, rows) => {
    const lines = drawn({ config: { model: 'a-model-with-a-long-name', provider: 'openai-compat' }, connectionState: 'checking' }, columns, rows);
    for (const line of lines) expect(visibleLength(line)).toBeLessThanOrEqual(columns);
    expect(lines).toContain(' /resume    /model    /help');
    expect(lines.length).toBeLessThanOrEqual(5);
  });
});
