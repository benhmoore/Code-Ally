/** The number of commands running in the background, whichever agent started them. */
import { useEffect, useState } from 'react';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { useActivityStreamContext } from '../contexts/ActivityContext.js';
import { ActivityEventType } from '@shared/index.js';

/** Lets the process manager settle first. */
const SETTLE_MS = 50;

const countRunning = (): number =>
  ServiceRegistry.getInstance().get('bash_process_manager')?.listProcesses().filter(({ status }) => status === 'running').length ?? 0;

export function useBackgroundProcesses(): number {
  const [count, setCount] = useState(countRunning);
  const activityStream = useActivityStreamContext();

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => setCount(countRunning());
    update();
    // An agent has a stream of its own, which only the whole tree of streams includes.
    const stop = activityStream.observeTree(({ type }) => {
      if (type !== ActivityEventType.TOOL_CALL_END && type !== ActivityEventType.BACKGROUND_PROCESS_EXIT) return;
      clearTimeout(timer);
      timer = setTimeout(update, SETTLE_MS);
    });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [activityStream]);

  return count;
}
