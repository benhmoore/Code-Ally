import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CRYPTO_SALTS, CryptoService } from '../CryptoService.js';

describe('CryptoService', () => {
  let testDirectory: string;
  let keyPath: string;

  beforeEach(async () => {
    testDirectory = await fs.mkdtemp(join(tmpdir(), 'code-ally-crypto-'));
    keyPath = join(testDirectory, '.secret-key');
  });

  afterEach(async () => {
    await fs.rm(testDirectory, { recursive: true, force: true });
  });

  it('encrypts and decrypts with the installation-local key', () => {
    const crypto = new CryptoService({ salt: CRYPTO_SALTS.CONFIG, keyPath });
    expect(crypto.decrypt(crypto.encrypt('secret-value'))).toBe('secret-value');
  });

  it('rejects what another installation encrypted', () => {
    const [mine, other] = [keyPath, join(testDirectory, '.other-key')]
      .map(path => new CryptoService({ salt: CRYPTO_SALTS.CONFIG, keyPath: path })) as [CryptoService, CryptoService];
    expect(() => mine.decrypt(other.encrypt('secret-value'))).toThrow();
  });

  it('rejects a corrupt installation key instead of silently replacing it', async () => {
    await fs.writeFile(keyPath, 'not-a-valid-key', { mode: 0o600 });
    const crypto = new CryptoService({ salt: CRYPTO_SALTS.CONFIG, keyPath });

    expect(() => crypto.encrypt('secret-value')).toThrow('Invalid installation encryption key');
  });
});
