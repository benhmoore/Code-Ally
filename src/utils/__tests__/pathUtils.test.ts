import { describe, expect, it } from 'vitest';
import { displayPath, homePath } from '../pathUtils.js';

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
