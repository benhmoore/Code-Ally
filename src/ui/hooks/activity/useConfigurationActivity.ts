/** Follow saved settings. */
import { ActivityEventType } from '@shared/index.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import type { AppActions } from '../../contexts/AppContext.js';
import { useActivityEvent } from '../useActivityEvent.js';

export function useConfigurationActivity(actions: AppActions): void {
  useActivityEvent(ActivityEventType.CONFIG_UPDATED, ({ data: patch }) => {
    // Credentials stay out of the event. Read them from the same saved
    // settings as the endpoint before diagnostics can run.
    const connectionChanged = 'endpoint' in patch || 'provider' in patch || !Object.keys(patch).length;
    const current = connectionChanged && ServiceRegistry.getInstance().get('config_manager')?.getConfig();
    actions.updateConfig(current ? { ...patch, api_key: current.api_key } : patch);
  });
}
