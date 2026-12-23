/** Subscribe to the runtime permission owner and persist explicit mode changes. */
import { useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { applyRuntimeConfigUpdates } from '@services/RuntimeConfigSync.js';
import type { PermissionSnapshot } from '@services/PermissionPolicyService.js';
import { PERMISSION_MODE_LABELS, type PermissionMode } from '../../security/PermissionMode.js';
import type { Config } from '@shared/index.js';
import { nextPermissionMode } from '../utils/permissionPresentation.js';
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
  /** The mode on disk while a write is under way, which is where a failed one leads back to. */
  const saved = useRef<PermissionMode>(undefined);
  /** `announce` where the mode is not on screen to be seen changing. */
  const cycle = useCallback((announce = false) => {
    const registry = ServiceRegistry.getInstance();
    const manager = registry.get('config_manager');
    if (!manager) {
      notify('Permission mode not changed: settings are unavailable', { failed: true });
      return;
    }
    const apply = (mode: PermissionMode) => {
      const change = { permission_mode: mode };
      manager.applyRuntimeOverrides(change);
      applyRuntimeConfigUpdates(registry, change);
      actions.updateConfig(change);
    };
    const current = () => manager.getConfig().permission_mode;
    const before = current();
    apply(nextPermissionMode(before));
    if (announce) notify(`Permission mode: ${PERMISSION_MODE_LABELS[current()]}`);
    // The write under way takes the latest mode along.
    if (saved.current !== undefined) return;
    saved.current = before;
    void (async () => {
      try {
        while (saved.current !== current()) {
          const mode = current();
          await manager.setValue('permission_mode', mode);
          saved.current = mode;
        }
      } catch (error) {
        apply(saved.current!);
        notify(`Permission mode not changed: ${formatError(error)}`, { failed: true });
      } finally {
        saved.current = undefined;
      }
    })();
  }, [actions, notify]);
  return { effectiveMode, cycle };
}
