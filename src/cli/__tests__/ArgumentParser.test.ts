/**
 * Tests for ArgumentParser
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ArgumentParser, type CLIOptions } from '../ArgumentParser.js';

describe('ArgumentParser', () => {
  let parser: ArgumentParser;

  beforeEach(() => {
    parser = new ArgumentParser();
  });

  describe('Model Settings', () => {
    it('should parse --model flag', () => {
      const options = parser.parse(['node', 'ally', '--model', 'qwen2.5:7b']);
      expect(options.model).toBe('qwen2.5:7b');
    });

    it('preserves provider selection alongside endpoint and model overrides', () => {
      const options = parser.parse(['node', 'ally', '--provider', 'openai-compat',
        '--endpoint', 'http://127.0.0.1:8014', '--model', 'local/model']);
      expect(options).toMatchObject({
        provider: 'openai-compat', endpoint: 'http://127.0.0.1:8014', model: 'local/model',
      });
    });

    it('should parse --endpoint flag', () => {
      const options = parser.parse([
        'node',
        'ally',
        '--endpoint',
        'http://localhost:11434',
      ]);
      expect(options.endpoint).toBe('http://localhost:11434');
    });

    it('should parse --temperature flag', () => {
      const options = parser.parse(['node', 'ally', '--temperature', '0.7']);
      expect(options.temperature).toBe(0.7);
    });

    it('should parse --context-size flag', () => {
      const options = parser.parse(['node', 'ally', '--context-size', '32768']);
      expect(options.contextSize).toBe(32768);
    });

    it('should parse --max-tokens flag', () => {
      const options = parser.parse(['node', 'ally', '--max-tokens', '4096']);
      expect(options.maxTokens).toBe(4096);
    });
  });

  describe('Configuration Management', () => {
    it('should parse --init flag', () => {
      const options = parser.parse(['node', 'ally', '--init']);
      expect(options.init).toBe(true);
    });

    it('should parse --configs flag', () => {
      const options = parser.parse(['node', 'ally', '--configs']);
      expect(options.configs).toBe(true);
    });

    it('should parse --config-show flag without field', () => {
      const options = parser.parse(['node', 'ally', '--config-show']);
      expect(options.configShow).toBe(true);
    });

    it('should parse --config-show flag with field', () => {
      const options = parser.parse(['node', 'ally', '--config-show', 'model']);
      expect(options.configShow).toBe('model');
    });

    it('should parse --config-set flag', () => {
      const options = parser.parse(['node', 'ally', '--config-set', 'model=llama3.2']);
      expect(options.configSet).toBe('model=llama3.2');
    });

    it('should parse --config-reset flag without field', () => {
      const options = parser.parse(['node', 'ally', '--config-reset']);
      expect(options.configReset).toBe(true);
    });

    it('should parse --config-reset flag with field', () => {
      const options = parser.parse(['node', 'ally', '--config-reset', 'model']);
      expect(options.configReset).toBe('model');
    });
  });

  describe('Logging', () => {
    it('should parse --verbose flag', () => {
      const options = parser.parse(['node', 'ally', '--verbose']);
      expect(options.verbose).toBe(true);
    });

    it('should parse -v shorthand', () => {
      const options = parser.parse(['node', 'ally', '-v']);
      expect(options.verbose).toBe(true);
    });

    it('should parse --debug flag', () => {
      const options = parser.parse(['node', 'ally', '--debug']);
      expect(options.debug).toBe(true);
    });
  });

  describe('Session Management', () => {
    it('should parse --session flag', () => {
      const options = parser.parse([
        'node',
        'ally',
        '--session',
        'my-session',
      ]);
      expect(options.session).toBe('my-session');
    });

    it('should parse --once flag', () => {
      const options = parser.parse([
        'node',
        'ally',
        '--once',
        'Hello world',
      ]);
      expect(options.once).toBe('Hello world');
    });

    it('should parse -1 shorthand', () => {
      const options = parser.parse(['node', 'ally', '-1', 'Hello world']);
      expect(options.once).toBe('Hello world');
    });

    it('should parse --session-list flag', () => {
      const options = parser.parse(['node', 'ally', '--session-list']);
      expect(options.sessionList).toBe(true);
    });

    it('should parse --session-delete flag', () => {
      const options = parser.parse([
        'node',
        'ally',
        '--session-delete',
        'old-session',
      ]);
      expect(options.sessionDelete).toBe('old-session');
    });

    it('should parse --no-session flag', () => {
      const options = parser.parse(['node', 'ally', '--no-session']);
      expect(options.noSession).toBe(true);
    });

    it('should parse --resume flag without value', () => {
      const options = parser.parse(['node', 'ally', '--resume']);
      expect(options.resume).toBe(true);
    });

    it('should parse --resume flag with session name', () => {
      const options = parser.parse([
        'node',
        'ally',
        '--resume',
        'session-123',
      ]);
      expect(options.resume).toBe('session-123');
    });

    it('should parse an interactive readiness marker path', () => {
      const options = parser.parse(['node', 'ally', '--ready-file', '/tmp/ally.ready']);
      expect(options.readyFile).toBe('/tmp/ally.ready');
    });
  });

  describe('Advanced Settings', () => {
    it.each(['manual', 'auto', 'allow-all'])('parses explicit permission mode %s', permissionMode => {
      expect(parser.parse(['node', 'ally', '--permission-mode', permissionMode]).permissionMode).toBe(permissionMode);
    });

    it('supports the explicit legacy manual flag without changing the default', () => {
      expect(parser.parse(['node', 'ally', '--no-auto-confirm']).autoConfirm).toBe(false);
    });

    it('rejects contradictory legacy and canonical permission flags', () => {
      expect(() => parser.parse(['node', 'ally', '--permission-mode', 'auto', '--auto-confirm'])).toThrow('Conflicting permission flags');
    });

    it('should parse --auto-confirm flag', () => {
      const options = parser.parse(['node', 'ally', '--auto-confirm']);
      expect(options.autoConfirm).toBe(true);
    });

    it('should parse --durable-objective independently from authorization', () => {
      const options = parser.parse(['node', 'ally', '--durable-objective']);
      expect(options.durableObjective).toBe(true);
      expect(options.autoConfirm).toBeUndefined();
    });
  });

  describe('Multiple Flags', () => {
    it('should parse multiple flags together', () => {
      const options = parser.parse([
        'node',
        'ally',
        '--model',
        'qwen2.5:7b',
        '--temperature',
        '0.5',
        '--verbose',
        '--session',
        'test-session',
      ]);

      expect(options.model).toBe('qwen2.5:7b');
      expect(options.temperature).toBe(0.5);
      expect(options.verbose).toBe(true);
      expect(options.session).toBe('test-session');
    });

    it('should parse complex command with many flags', () => {
      const options = parser.parse([
        'node',
        'ally',
        '--model',
        'llama2',
        '--endpoint',
        'http://localhost:11434',
        '--temperature',
        '0.3',
        '--context-size',
        '16384',
        '--max-tokens',
        '7000',
        '--verbose',
      ]);

      expect(options.model).toBe('llama2');
      expect(options.endpoint).toBe('http://localhost:11434');
      expect(options.temperature).toBe(0.3);
      expect(options.contextSize).toBe(16384);
      expect(options.maxTokens).toBe(7000);
      expect(options.verbose).toBe(true);
    });
  });

  describe('Default Values', () => {
    it('should return undefined for unprovided optional flags', () => {
      const options = parser.parse(['node', 'ally']);

      expect(options.model).toBeUndefined();
      expect(options.init).toBeUndefined();
      expect(options.verbose).toBeUndefined();
      expect(options.session).toBeUndefined();
    });
  });

  describe('Edge Cases', () => {
    it('should handle empty arguments gracefully', () => {
      const options = parser.parse(['node', 'ally']);
      expect(options).toBeDefined();
    });

    it('should handle quoted strings in --once', () => {
      const options = parser.parse([
        'node',
        'ally',
        '--once',
        'What is the meaning of life?',
      ]);
      expect(options.once).toBe('What is the meaning of life?');
    });
  });
});
