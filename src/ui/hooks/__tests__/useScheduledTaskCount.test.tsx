import React from 'react';
import { Text } from 'ink';
import { expect, it, vi } from 'vitest';
import { ActivityStream } from '@services/ActivityStream.js';
import { ServiceRegistry } from '@services/ServiceRegistry.js';
import { ActivityEventType } from '@shared/index.js';
import { mountSurface } from '../../components/__tests__/helpers/keys.js';
import { ActivityProvider } from '../../contexts/ActivityContext.js';
import { useScheduledTaskCount } from '../useScheduledTaskCount.js';

it('counts the enabled tasks, and keeps the count when they cannot be read', async () => {
  const listCurrentProject = vi.fn(async () => [{ enabled: true }, { enabled: false }]);
  ServiceRegistry.getInstance().registerInstance('scheduled_task_manager', { listCurrentProject } as never);
  const stream = new ActivityStream();
  const Count = () => <Text>{useScheduledTaskCount()} scheduled</Text>;
  const view = mountSurface(<ActivityProvider activityStream={stream}><Count/></ActivityProvider>);
  await vi.waitFor(() => expect(view.frame()).toContain('1 scheduled'));

  listCurrentProject.mockRejectedValue(new Error('scheduled_tasks.json cannot be read'));
  stream.emit({ id: 'changed', type: ActivityEventType.SCHEDULED_TASKS_UPDATED, timestamp: 0, data: {} });
  await vi.waitFor(() => expect(listCurrentProject).toHaveBeenCalledTimes(2));
  // The run fails here if nobody handles the rejection, which would end the app.
  await new Promise(resolve => { setImmediate(resolve); });
  expect(view.frame()).toContain('1 scheduled');
});
