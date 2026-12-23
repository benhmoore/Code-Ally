/**
 * useScheduledTaskCount Hook
 *
 * Provides the count of enabled scheduled tasks for the current project/profile.
 */

import { useEffect, useState } from 'react';
import { logger } from '@services/Logger.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { useActivityStreamContext } from '../contexts/ActivityContext.js';
import { ActivityEventType } from '@shared/index.js';

export function useScheduledTaskCount(): number {
  const [count, setCount] = useState(0);
  const activityStream = useActivityStreamContext();

  useEffect(() => {
    let cancelled = false;
    const update = () => {
      const listed = ServiceRegistry.getInstance().get('scheduled_task_manager')?.listCurrentProject() ?? Promise.resolve([]);
      void listed.then(
        tasks => { if (!cancelled) setCount(tasks.filter(task => task.enabled).length); },
        // A count is not worth interrupting anyone for. `/schedule` says why they cannot be read.
        error => logger.debug('[SCHEDULE] Could not count the scheduled tasks:', error),
      );
    };

    update();
    const unsubscribe = activityStream.subscribe(ActivityEventType.SCHEDULED_TASKS_UPDATED, update);
    const interval = setInterval(update, 60_000);

    return () => {
      cancelled = true;
      unsubscribe();
      clearInterval(interval);
    };
  }, [activityStream]);

  return count;
}
