/** Subscribe to the runtime permission owner and persist explicit mode changes. */
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { applyRuntimeConfigUpdates } from '@services/RuntimeConfigSync.js';
import type { PermissionSnapshot } from '@services/PermissionPolicyService.js';
import type { PermissionMode } from '../../security/PermissionMode.js';
import type { Config } from '@shared/index.js';
import { nextPermissionMode, permissionModeLabel } from '../utils/permissionPresentation.js';
import type { AppActions } from '../contexts/AppContext.js';
import type { Notify } from '../shell/notices.js';
import { formatError } from '@utils/errorUtils.js';

const noSubscribe = () => () => {};

function usePolicySource(requestedMode: PermissionMode) {
  const policy = ServiceRegistry.getInstance().get('permission_policy');
  const fallback = useMemo<PermissionSnapshot>(
    () => ({
      requestedMode,
      effectiveMode: 'manual',
      reviewing: false,
      fallbackReason: requestedMode === 'auto' ? 'Automatic review is unavailable in this session.' : undefined,
    }),
    [requestedMode]
  );
  const getFallback = useCallback(() => fallback, [fallback]);
  return { subscribe: policy?.subscribe ?? noSubscribe, getSnapshot: policy?.getSnapshot ?? getFallback };
}

/** Decision updates only rerender the audit surface that reads the full snapshot. */
export function usePermissionSnapshot(requestedMode: PermissionMode): PermissionSnapshot {
  const source = usePolicySource(requestedMode);
  return useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot);
}

export function usePermissionMode(config: Config, actions: Pick<AppActions, 'updateConfig'>, notify: Notify) {
  const { subscribe, getSnapshot } = usePolicySource(config.permission_mode);
  const getMode = useCallback(() => getSnapshot().effectiveMode, [getSnapshot]);
  const effectiveMode = useSyncExternalStore(subscribe, getMode, getMode);
  const changing = useRef(false);
  /** `announce` where the mode is not on screen to be seen changing. */
  const cycle = useCallback((announce = false) => {
    if (changing.current) return;
    const requested = getSnapshot().requestedMode;
    const next = nextPermissionMode(requested);
    const registry = ServiceRegistry.getInstance();
    const manager = registry.get('config_manager');
    if (!manager) {
      notify('Permission mode not changed: settings are unavailable', { failed: true });
      return;
    }
    changing.current = true;
    void manager
      .setValue('permission_mode', next)
      .then(() => {
        applyRuntimeConfigUpdates(registry, { permission_mode: next });
        actions.updateConfig({ permission_mode: next });
        if (announce) notify(`Permission mode: ${permissionModeLabel(next)}`);
      })
      .catch(error => notify(`Permission mode not changed: ${formatError(error)}`, { failed: true }))
      .finally(() => {
        changing.current = false;
      });
  }, [getSnapshot, actions, notify]);
  return { effectiveMode, cycle };
}
