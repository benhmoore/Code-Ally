import { describe, expect, it } from 'vitest';
import { displayPath, homePath, plural, truncateMiddle } from '../format.js';
import { visibleLength } from '@utils/terminalText.js';

describe('plural', () => {
  it('counts nouns, with their own plural where it is irregular', () => {
    expect(plural(1, 'file')).toBe('1 file');
    expect(plural(0, 'file')).toBe('0 files');
    expect(plural(1234, 'token')).toBe('1,234 tokens');
    expect(plural(2, 'match', 'matches')).toBe('2 matches');
  });
});

describe('paths', () => {
  const places = { cwd: '/home/ada/app', home: '/home/ada' };

  it.each([
    ['/home/ada/app/src/a.ts', 'src/a.ts'],
    ['/home/ada/app', '.'],
    ['/home/ada/app/..hidden', '..hidden'],
    ['/home/ada/application/a.ts', '~/application/a.ts'],
    ['/home/ada', '~'],
    ['/home/adam/a.ts', '/home/adam/a.ts'],
    ['/etc/hosts', '/etc/hosts'],
    ['src/a.ts', 'src/a.ts'],
  ])('shows %s as %s', (path, shown) => {
    expect(displayPath(path, places)).toBe(shown);
  });

  it('names the project itself from home', () => {
    expect(homePath('/home/ada/app', '/home/ada')).toBe('~/app');
    expect(homePath('/srv/app', '/home/ada')).toBe('/srv/app');
  });
});

describe('truncateMiddle', () => {
  it('leaves text that fits', () => {
    expect(truncateMiddle('src/a.ts', 8)).toBe('src/a.ts');
  });

  it('keeps the file name of a path', () => {
    expect(truncateMiddle('src/ui/components/ConversationStatus.tsx', 30)).toBe('src/ui…/ConversationStatus.tsx');
    expect(truncateMiddle('/Users/ada/code/project-one', 16)).toMatch(/…\/project-one$/);
  });

  it.each([0, 1, 2, 5, 9, 14])('fits %i columns, wide characters included', width => {
    for (const text of ['a/very/long/directory/name.ts', '文件/名称/很长的/文件名.ts', 'x'.repeat(40)])
      expect(visibleLength(truncateMiddle(text, width))).toBeLessThanOrEqual(width);
  });
});
