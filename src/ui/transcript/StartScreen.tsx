/** Where a new conversation starts: the project, the model that will answer, and three ways to go on. */
import React, { useState } from 'react';
import { Box, Text } from 'ink';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { Config } from '@shared/index.js';
import { settings } from '@config/modelConnections.js';
import { getGitBranch } from '@utils/gitUtils.js';
import { visibleLength } from '@utils/terminalText.js';
import { useTerminalRows } from '../hooks/useTerminalRows.js';
import type { ConnectionState } from '../hooks/useProviderDiagnostics.js';
import { homePath, truncateMiddle } from '../theme/format.js';
import { GLYPHS } from '../theme/glyphs.js';
import type { Role } from '../theme/theme.js';
import { useTheme } from '../theme/ThemeProvider.js';

const { version } = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };

const SEPARATOR = ` ${GLYPHS.separator} `;
/** Fewer rows are needed for the prompt and what opens above it. */
const ROOMY_ROWS = 18;

const STATES: Record<ConnectionState, { text: string; role: Role }> = {
  checking: { text: 'connecting…', role: 'muted' },
  connected: { text: 'connected', role: 'success' },
  unreachable: { text: 'cannot connect', role: 'danger' },
};
const COMMANDS = [['/resume', 'open a session'], ['/model', 'switch models'], ['/help', 'all commands']] as const;
const WITHOUT_MODEL = [['/config setup', 'choose a model'], ['/resume', 'open a session'], ['/help', 'all commands']] as const;

export interface StartScreenProps {
  width: number;
  config?: Partial<Config>;
  connectionState?: ConnectionState;
  plugins?: { active: number; total: number };
  mcpServers?: { active: number; total: number };
  /** One-off notices from session startup. */
  notices?: readonly string[];
}

export function StartScreen({ width, config, connectionState, plugins, mcpServers, notices = [] }: StartScreenProps) {
  const theme = useTheme();
  const roomy = useTerminalRows() >= ROOMY_ROWS;
  // Read once: the repository does not change while nothing has been asked.
  const [branch] = useState(getGitBranch);
  const cwd = process.cwd();
  const model = config?.model;
  const state = connectionState && STATES[connectionState];
  const connection = [config?.model_connections && settings(config as Config).primary, config?.provider].filter(Boolean).join(SEPARATOR);
  const extensions = [
    plugins?.total && `${plugins.active}/${plugins.total} plugins`,
    mcpServers?.total && `${mcpServers.active}/${mcpServers.total} MCP servers`,
  ].filter(Boolean).join(SEPARATOR);

  const commands = model ? COMMANDS : WITHOUT_MODEL;
  const explained = commands.reduce((sum, [command, what]) => sum + visibleLength(`${command} ${what}`), 4 * (commands.length - 1)) <= width - 1;
  return (
    <Box flexDirection="column" paddingLeft={1} width={width} marginTop={roomy ? 1 : 0}>
      <Text wrap="truncate-end"><Text {...theme.accent} bold>( o)&gt;  Ally</Text><Text {...theme.muted}> {version}</Text></Text>
      <Box marginTop={roomy ? 1 : 0}>
        <Text wrap="truncate-end">
          <Text bold>{basename(cwd) || cwd}</Text>{branch && <Text {...theme.muted}>{SEPARATOR}{branch}</Text>}
        </Text>
      </Box>
      {roomy && <Text {...theme.muted}>{truncateMiddle(homePath(cwd), width - 1)}</Text>}
      {model ? (
        <Text wrap="truncate-end">
          {model}{connection && <Text {...theme.muted}>{SEPARATOR}{connection}</Text>}
          {state && <><Text {...theme.muted}>{SEPARATOR}</Text><Text {...theme[state.role]}>{state.text}</Text></>}
        </Text>
      ) : <Text {...theme.warning} wrap="truncate-end">No model is set, so Ally cannot answer</Text>}
      {extensions && <Text {...theme.muted} wrap="truncate-end">{extensions}</Text>}
      <Box marginTop={roomy ? 1 : 0}>
        <Text wrap="truncate-end">
          {commands.map(([command, what], index) => <React.Fragment key={command}>
            {index > 0 && '    '}<Text {...theme.accent}>{command}</Text>{explained && <Text {...theme.muted}> {what}</Text>}
          </React.Fragment>)}
        </Text>
      </Box>
      {notices.map(notice => <Text key={notice} {...theme.muted}>{notice}</Text>)}
    </Box>
  );
}
