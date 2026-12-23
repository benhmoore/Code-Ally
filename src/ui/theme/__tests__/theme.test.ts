import { describe, expect, it } from 'vitest';
import { createTheme, PROFILE_COLORS, profileColor, type Role } from '../theme.js';

const STATES = ['success', 'warning', 'danger', 'info'] as const satisfies Role[];

describe('theme', () => {
  it.each(['dark', 'light', undefined] as const)('keeps states apart from each other and from every profile color (%s)', background => {
    for (const accent of PROFILE_COLORS) {
      const theme = createTheme({ accent, background });
      const colors = [theme.accent, ...STATES.map(role => theme[role])].map(style => style.color);
      expect(new Set(colors).size).toBe(colors.length);
      expect(theme.focus).toEqual({ ...theme.accent, bold: true });
    }
  });

  it('fills areas only on a background it knows', () => {
    const fills = (background?: 'dark' | 'light') => {
      const { userFill, addedFill, removedFill } = createTheme({ background });
      return [userFill, addedFill, removedFill].map(style => style.backgroundColor);
    };
    expect(fills()).toEqual([undefined, undefined, undefined]);
    expect(fills('dark').every(Boolean)).toBe(true);
    expect(fills('light').every(Boolean)).toBe(true);
    expect(fills('light')).not.toEqual(fills('dark'));
  });

  it('names no color when colors are off, and still marks what matters', () => {
    const theme = createTheme({ accent: 'magenta', background: 'light', color: false });
    for (const style of Object.values(theme)) {
      expect(style).not.toHaveProperty('color');
      expect(style).not.toHaveProperty('backgroundColor');
    }
    expect(theme.focus.bold).toBe(true);
    expect(theme.danger.bold).toBe(true);
    expect(theme.cursor.inverse).toBe(true);
  });

  it('reads a profile color that is no longer offered as its nearest replacement', () => {
    expect(profileColor('cyan')).toBe('#6ca8ff');
    expect(profileColor('#50fa7b')).toBe('#f1fa8c');
    expect(profileColor('magenta')).toBe('magenta');
    expect(profileColor('red')).toBe('yellow');
    expect(profileColor(undefined)).toBe('yellow');
  });
});
