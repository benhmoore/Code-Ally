import { useSyncExternalStore } from 'react';

// The active terminal viewport owns this transient count; never replay it from disk.
let count = 0;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function setPeerUnread(next: number) {
  if (next === count) return;
  count = next;
  for (const listener of listeners) listener();
}
export function usePeerUnread(): number {
  return useSyncExternalStore(subscribe, () => count, () => 0);
}
