/**
 * CommandHandler tests
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CommandHandler } from '../CommandHandler.js';
import { ConfigManager } from '@services/ConfigManager.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { FocusManager } from '@services/FocusManager.js';
import type { Message } from '@shared/index.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ActivityStream } from '@services/ActivityStream.js';
import type { CommandExecutionContext } from '../commands/types.js';
import { resultText } from '../commands/__tests__/helpers/resultText.js';

vi.mock('../../llm/ModelValidation.js', () => ({
  testModelCapabilities: vi.fn(async () => ({ supportsTools: true, supportsImages: true, fromCache: false })),
}));

class TestCommandHandler extends CommandHandler {
  constructor(agent: any, registry: ServiceRegistry, private readonly context: CommandExecutionContext) {
    super(agent, registry);
  }

  override handleCommand(input: string, messages: Message[]) {
    return super.handleCommand(input, messages, this.context);
  }
}

describe('CommandHandler', () => {
  let commandHandler: CommandHandler;
  let configManager: ConfigManager;
  let serviceRegistry: ServiceRegistry;
  let mockAgent: any;
  let tempDir: string;

  beforeEach(async () => {
    // Commands use deterministic offline model discovery and never the user's cache.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline test endpoint')));
    // Create service registry
    serviceRegistry = new ServiceRegistry();

    // Create and register services
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'ally-command-handler-'));
    configManager = new ConfigManager(path.join(tempDir, 'config.json'));
    await configManager.initialize();


    const focusManager = new FocusManager();

    // Register services with snake_case keys that CommandHandler expects
    serviceRegistry.registerInstance('config_manager', configManager);
    serviceRegistry.registerInstance('focus_manager', focusManager);

    // Mock agent
    mockAgent = {
      sendMessage: vi.fn(),
      getMessages: vi.fn(() => []),
    };

    // Create command handler
    const activityStream = new ActivityStream();
    commandHandler = new TestCommandHandler(mockAgent, serviceRegistry, {
      route: { id: 'main', kind: 'primary', agent: mockAgent, activityStream, isAvailable: () => true },
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('parseCommand', () => {
    it('should parse simple commands', async () => {
      const result = await commandHandler.handleCommand('/help', []);
      expect(resultText(result)).toContain('/help');
    });

    it('should parse commands with arguments', async () => {
      const result = await commandHandler.handleCommand('/model test-model', []);
      expect(resultText(result)).toContain('test-model');
    });

    it('should ignore non-commands', async () => {
      const result = await commandHandler.handleCommand('not a command', []);
      expect(result).toBeUndefined();
    });
  });

  describe('Core Commands', () => {
    it('should handle /help', async () => {
      const result = await commandHandler.handleCommand('/help', []);
      expect(resultText(result)).toContain('**Core**');
      expect(resultText(result)).not.toContain('/agent');
    });

    it('should handle /config-show', async () => {
      const result = await commandHandler.handleCommand('/config', []);
      expect(resultText(result)).toContain('/config show all');
    });

    it('should handle /config set', async () => {
      const result = await commandHandler.handleCommand('/config set temperature=0.5', []);
      expect(resultText(result)).toContain('Saved temperature');
    });

    it('should handle /config-reset', async () => {
      // First change a value
      await commandHandler.handleCommand('/config set temperature=0.9', []);

      // Then reset
      const result = await commandHandler.handleCommand('/config reset', []);
      expect(resultText(result)).toContain('reset');
    });

    it('should handle /model', async () => {
      const result = await commandHandler.handleCommand('/model', []);
      expect(resultText(result)).toMatch(/Error fetching models|Current model|Failed to fetch|No models were reported/);
    });

    it('should handle /model <name>', async () => {
      const result = await commandHandler.handleCommand('/model qwen2.5-coder', []);
      expect(resultText(result)).toContain('Primary model set to qwen2.5-coder');
    });

    it('should handle /debug', async () => {
      const result = await commandHandler.handleCommand('/debug', []);
      expect(resultText(result)).toContain('Debug Commands');
    });
  });

  describe('Focus Commands', () => {
    it('should handle /focus without args', async () => {
      const result = await commandHandler.handleCommand('/focus', []);
      expect(resultText(result)).toContain('focus');
    });

    it('should handle /focus <path>', async () => {
      const result = await commandHandler.handleCommand('/focus .', []);
      expect(result?.kind).not.toBe('error');
    });

    it('should handle /defocus', async () => {
      const result = await commandHandler.handleCommand('/defocus', []);
      expect(result?.kind).not.toBe('error');
    });
  });

  describe('Project Commands', () => {
    // /project view and /project clear operate on ALLY.md in the cwd, so run
    // them against the temp dir rather than the repo checkout.
    let originalCwd: string;

    beforeEach(() => {
      originalCwd = process.cwd();
      process.chdir(tempDir);
    });

    afterEach(() => {
      process.chdir(originalCwd);
    });

    it('should report a missing ALLY.md for /project view', async () => {
      const result = await commandHandler.handleCommand('/project view', []);
      expect(resultText(result)).toContain('No ALLY.md found');
    });

    it('should show ALLY.md contents for /project view', async () => {
      await writeFile(path.join(tempDir, 'ALLY.md'), '# ALLY.md\n\nhello project\n');
      const result = await commandHandler.handleCommand('/project view', []);
      expect(resultText(result)).toContain('hello project');
    });

    it('should delete ALLY.md for /project clear', async () => {
      const allyPath = path.join(tempDir, 'ALLY.md');
      await writeFile(allyPath, '# ALLY.md\n');
      const result = await commandHandler.handleCommand('/project clear', []);
      expect(resultText(result)).toContain('Deleted ALLY.md');
      expect(existsSync(allyPath)).toBe(false);
    });

    it('should be a no-op for /project clear without ALLY.md', async () => {
      const result = await commandHandler.handleCommand('/project clear', []);
      expect(resultText(result)).toContain('There is no ALLY.md');
    });
  });


  describe('Error Handling', () => {
    it('should handle unknown commands', async () => {
      const result = await commandHandler.handleCommand('/unknown', []);
      expect(resultText(result)).toContain('Unknown command');
    });

    it('should handle invalid config values', async () => {
      const result = await commandHandler.handleCommand('/config invalid', []);
      expect(resultText(result)).toMatch(/Invalid|format/);
    });
  });

  describe('conversation scopes', () => {
    it('rejects primary-only commands from a child route while allowing application commands', async () => {
      const raw = new CommandHandler(mockAgent, serviceRegistry);
      const childContext: CommandExecutionContext = {
        route: {
          id: 'child',
          kind: 'child',
          isAvailable: () => true,
          agent: mockAgent,
          activityStream: new ActivityStream('child'),
        },
      };

      await expect(raw.handleCommand('/debug', [], childContext)).resolves.toMatchObject({
        kind: 'error',
        message: expect.stringContaining('primary conversation'),
      });
      await expect(raw.handleCommand('/help', [], childContext)).resolves.toMatchObject({
        kind: 'report',
        markdown: expect.stringContaining('/help'),
      });
    });
  });
});
