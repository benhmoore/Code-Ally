import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../defaults.js';
import { CONFIG_CATEGORIES, CONFIG_DESCRIPTIONS, formatConfigValue, INTERNAL_SETTINGS, settingName } from '../metadata.js';
import type { Config } from '../../types/index.js';

const listed = Object.values(CONFIG_CATEGORIES).flat();

describe('what settings look like', () => {
  it('has every setting in one category, except those Ally keeps for itself', () => {
    const all = (Object.keys(DEFAULT_CONFIG) as (keyof Config)[]).filter(key => !INTERNAL_SETTINGS.has(key));
    expect([...listed].sort()).toEqual(all.sort());
  });

  it('gives each a name of its own that starts like a sentence', () => {
    const names = listed.map(settingName);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[A-Z][^_]*$/);
  });

  it('describes each in what fits below a list', () => {
    for (const key of listed) expect(CONFIG_DESCRIPTIONS[key].length, key).toBeLessThanOrEqual(160);
  });

  it.each<[keyof Config, unknown, string]>([
    ['context_size', 32768, '32,768 tokens'],
    ['bash_timeout', 1, '1 second'],
    ['tool_result_max_context_percent', 20, '20%'],
    ['diff_display_max_file_size', 102400, '100 KB'],
    ['tool_call_activity_timeout', 0, 'Off'],
    ['temperature', 0, '0'],
  ])('writes %s=%s as %j', (key, value, shown) => {
    expect(formatConfigValue(key, value as never)).toBe(shown);
  });
});
