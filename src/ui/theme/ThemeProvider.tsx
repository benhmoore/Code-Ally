import React, { createContext, useContext, useMemo, useSyncExternalStore } from 'react';
import type { Config } from '@shared/index.js';
import type { TerminalInputStream } from '@utils/terminalInput.js';
import { createTheme, type Theme } from './theme.js';

const ThemeContext = createContext<Theme>(createTheme());
export const useTheme = (): Theme => useContext(ThemeContext);

const UNKNOWN = { subscribe: () => () => {}, get: () => undefined };

export function ThemeProvider({ setting, accent, color, input, children }: {
  setting: Config['theme'];
  accent?: string;
  color?: boolean;
  /** Reports the terminal's background, at any time after startup. */
  input?: TerminalInputStream;
  children: React.ReactNode;
}) {
  const source = useMemo(() => input
    ? { subscribe: (changed: () => void) => input.onReport(changed), get: () => input.background }
    : UNKNOWN, [input]);
  const reported = useSyncExternalStore(source.subscribe, source.get);
  const background = setting === 'auto' ? reported : setting;
  const theme = useMemo(() => createTheme({ accent, color, background }), [accent, color, background]);
  return <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>;
}
