import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);

it('keeps settings and integrations inside the configured data directory', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'ally data isolation '));
  try {
    const script = `
      import assert from 'node:assert/strict';
      import { readdirSync } from 'node:fs';
      import path from 'node:path';
      import { IntegrationStore } from './src/services/IntegrationStore.ts';
      import { ConfigManager } from './src/services/ConfigManager.ts';
      const integrations = new IntegrationStore();
      const settings = new ConfigManager();
      const root = path.resolve(process.env.ALLY_DATA_DIR);
      assert.equal(path.dirname(integrations.file.path), root);
      await settings.initialize();
      await settings.setValue('api_key', 'fixture');
      await integrations.initialize();
      await integrations.saveSettings();
      assert.deepEqual(readdirSync(root).sort(), ['.secret-key', 'config.json', 'integrations.json']);
      console.log('isolated');
    `;
    const result = await run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: { ...process.env, ALLY_DATA_DIR: directory },
      timeout: 15000,
    });
    expect(result.stdout).toContain('isolated');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
