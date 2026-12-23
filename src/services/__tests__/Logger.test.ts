import { afterEach, expect, it, vi } from 'vitest';
import { logger, LogLevel } from '../Logger.js';

const level = logger.getLevel();
afterEach(() => { logger.setLevel(level); vi.restoreAllMocks(); });

it('goes back to the level it had when debug logging stops', () => {
  for (const before of [LogLevel.ERROR, LogLevel.INFO]) {
    logger.setLevel(before);
    logger.setLevel(LogLevel.DEBUG);
    logger.setLevel(LogLevel.DEBUG);
    logger.stopDebug();
    expect(logger.getLevel()).toBe(before);
  }
  logger.stopDebug();
  expect(logger.getLevel()).toBe(LogLevel.INFO);
});
