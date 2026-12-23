/** Colours a profile can have. None of them says that something succeeded, failed or informs. */
export const PROFILE_COLORS = ['yellow', '#6ca8ff', '#bd93f9', 'magenta', '#f1fa8c', '#ff79c6'] as const;
export const DEFAULT_PROFILE_COLOR = PROFILE_COLORS[0];

/** Profiles saved with a colour that now has a meaning of its own. */
const NEAREST_PROFILE_COLOR: Readonly<Record<string, string>> = {
  cyan: '#6ca8ff',
  '#8be9fd': '#6ca8ff',
  '#50fa7b': '#f1fa8c',
};

export function profileColor(stored: unknown): string {
  if (typeof stored !== 'string') return DEFAULT_PROFILE_COLOR;
  const color = NEAREST_PROFILE_COLOR[stored] ?? stored;
  return PROFILE_COLORS.find(known => known === color) ?? DEFAULT_PROFILE_COLOR;
}
