import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TrustManager, PermissionChoice } from '../../agent/TrustManager.js';
import { ActivityStream } from '../../services/ActivityStream.js';
import { ActivityEventType } from '../../types/index.js';
import { getProjectSessionsDir } from '../../config/paths.js';
import { PermissionManager } from '../PermissionManager.js';
import { PermissionDeniedError } from '../PathSecurity.js';
import type { BaseTool } from '../../tools/BaseTool.js';
import { ToolCapability } from '../../tools/ToolCapability.js';

const shellTool = {
  capabilitiesFor: () => [ToolCapability.ShellExec],
  getFunctionDefinition: () => ({ type: 'function', function: { name: 'bash', description: '', parameters: { type: 'object', properties: {} } } }),
  requiresConfirmation: () => true,
  getShellCommand: (args: Record<string, unknown>) => String(args.command),
} as Partial<BaseTool> as BaseTool;

describe('PermissionManager shell resources', () => {
  it('allows a read-only pipeline over a project-owned session artifact in Allow-all mode', async () => {
    const trust = new TrustManager('manual');
    trust.setPermissionMode('allow-all');
    const manager = new PermissionManager(trust);
    const artifact = path.join(getProjectSessionsDir(), 'session', 'tool-results', 'call.txt');

    await expect(manager.checkPermission('bash', {
      command: `grep -E "Test Files|FAIL" ${artifact} | tail -30`,
      working_dir: process.cwd(),
    }, shellTool)).resolves.toBe(true);
  });

  it('does not silently authorize a pipeline that reads an unapproved absolute path', async () => {
    const stream = new ActivityStream();
    const requested: string[] = [];
    stream.subscribe(ActivityEventType.PERMISSION_REQUEST, event => {
      requested.push((event.data as { command?: string }).command ?? '');
      stream.emit({
        id: 'answer',
        type: ActivityEventType.PERMISSION_RESPONSE,
        timestamp: 0,
        data: { requestId: (event.data as { requestId: string }).requestId, choice: PermissionChoice.DENY },
      });
    });
    const trust = new TrustManager('manual', stream);
    trust.setPermissionMode('allow-all');
    const manager = new PermissionManager(trust);

    await expect(manager.checkPermission('bash', {
      command: 'grep root /etc/passwd | tail -5',
      working_dir: process.cwd(),
    }, shellTool)).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(requested).toHaveLength(1);
  });
});
