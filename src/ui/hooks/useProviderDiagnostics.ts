import { useEffect, useState } from 'react';
import { runStartupValidation } from '../../cli/validation.js';
import type { ActivityStream } from '../../services/ActivityStream.js';
import { formatError } from '../../utils/errorUtils.js';
import { ActivityEventType, type Config } from '../../types/index.js';

export type ConnectionState = 'checking' | 'connected' | 'refused' | 'unreachable';

/** Advisory discovery runs after mount and never takes focus from active input. Returns what it found, once it looks. */
export function useProviderDiagnostics(enabled: boolean, config: Config, stream: ActivityStream): ConnectionState | undefined {
  const [state, setState] = useState<ConnectionState>();
  const { provider, endpoint, model, api_key } = config;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setState('checking');
    const report = (message: string) => {
      stream.emit({ id: `provider-diagnostic-${Date.now()}`, timestamp: Date.now(),
        type: ActivityEventType.STATUS_MESSAGE, data: { message, severity: 'error' } });
    };
    // Snapshot only the values discovery uses, so unrelated config updates do
    // not restart requests. Cleanup rejects stale results after a model switch.
    void runStartupValidation({ provider, endpoint, model, api_key } as Config, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setState(result.providerConnected ? 'connected' : result.reached ? 'refused' : 'unreachable');
      if (!result.providerConnected) {
        report(result.reached ? `${result.error}. Check it with /connections.`
          : `${result.error}. Start the server, or choose another with /config setup.`);
      } else if (result.modelStatus === 'missing') {
        report(`${endpoint} does not list the model ${model}. Choose one with /model.`);
      }
    }).catch(error => {
      if (controller.signal.aborted) return;
      setState('unreachable');
      report(`Could not check the connection: ${formatError(error)}. Look at it with /connections.`);
    });
    return () => controller.abort();
  }, [enabled, provider, endpoint, model, api_key, stream]);
  return state;
}
